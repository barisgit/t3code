import type { ConnectedClient } from "@repo/session-client";
import {
  ACCOUNTS_STATUS_KEY,
  ACCOUNTS_TOPIC,
  type AccountQuotaWindow,
  type AccountRow,
  type AccountStatus,
} from "@repo/session-model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { LUME_PROVIDER, lumeCall } from "./errors.ts";

function durationOf(minutes: number | undefined) {
  if (minutes === 300) return { kind: "session", label: "Session" } as const;
  if (minutes === 10080) return { kind: "weekly", label: "Weekly" } as const;
  if (minutes === 43200) return { kind: "monthly", label: "Monthly" } as const;
  if (minutes === undefined) return { kind: "other" } as const;
  const label =
    minutes % 1440 === 0
      ? `${minutes / 1440}d`
      : minutes % 60 === 0
        ? `${minutes / 60}h`
        : `${minutes} min`;
  return { kind: "other", label } as const;
}

function windowName({ durationMinutes, meter, id }: AccountQuotaWindow) {
  const duration = durationOf(durationMinutes);
  return [duration.label, meter].filter(Boolean).join(" · ") || id;
}

/** The services T3 has its own driver for. An account there joins T3's own login of it. */
const SUBSCRIPTIONS = new Map([
  ["openai-codex", { driver: ProviderDriverKind.make("codex"), product: "ChatGPT" }],
  ["anthropic-oauth", { driver: ProviderDriverKind.make("claudeAgent"), product: "Claude" }],
]);

/** `window` with the name and id T3's own driver gives it. */
function nativeWindow(
  provider: string,
  window: ServerProviderUsageWindow,
  meter: string | undefined,
): ServerProviderUsageWindow {
  if (provider !== "anthropic-oauth") return window;
  if (window.id === "5h") return { ...window, id: "five_hour" };
  if (window.id === "7d") return { ...window, id: "seven_day" };
  if (!window.id.startsWith("7d_") || !meter) return window;
  const label = meter.charAt(0).toUpperCase() + meter.slice(1);
  return { ...window, id: claudeScopedWindowId(label), label };
}

function accountLimits(
  { accountId, provider, label: listed, identity, plan, quota, preferences }: AccountRow,
  now: string,
  providers: ReadonlyMap<string, string> | undefined,
): UsageLimitSourceAccount {
  const checkedAt =
    quota?.at === undefined ? now : DateTime.formatIso(DateTime.makeUnsafe(quota.at));
  const windows: ServerProviderUsageWindow[] = [];
  const blocked: string[] = [];
  if (quota && quota.status !== "unreadable") {
    const names = quota.windows.map(windowName);
    for (const [index, window] of quota.windows.entries()) {
      const { id, usedFraction, resetsAt, durationMinutes } = window;
      const name = names[index]!;
      const label = names.indexOf(name) === names.lastIndexOf(name) ? name : `${name} · ${id}`;
      if (window.blocked) blocked.push(label);
      if (usedFraction === undefined || !Number.isFinite(usedFraction)) continue;
      windows.push(
        nativeWindow(
          provider,
          {
            id,
            label,
            kind: durationOf(durationMinutes).kind,
            usedPercent: clampPercent(usedFraction * 100),
            ...(durationMinutes === undefined ? {} : { windowDurationMins: durationMinutes }),
            ...(resetsAt === undefined
              ? {}
              : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)) }),
          },
          window.meter,
        ),
      );
    }
  }
  const subscription = SUBSCRIPTIONS.get(provider);
  // lume identifies a login by its email, and an API key by its masked text.
  const email = identity?.includes("@") ? identity : undefined;
  const key = identity?.includes("…") ? identity : undefined;
  const keyIsTelling = key !== undefined && /(?:[^a-z0-9]*[a-z0-9]){4}/i.test(key);
  // The listed label can hold an email or an internal id, so only what the user typed or a masked
  // key names an account.
  const label = [preferences?.label, key].find((name) => name && !name.includes("@"));
  // An account of a service lume does not name is listed as the service's name and the id.
  const service =
    providers?.get(provider) ??
    (listed.endsWith(` ${accountId}`) ? listed.slice(0, -accountId.length).trim() : provider);
  return {
    id: accountId,
    driver: subscription?.driver ?? LUME_PROVIDER,
    ...(subscription ? {} : { service: { id: provider, label: service } }),
    ...(label ? { label } : {}),
    ...(email ? { email } : {}),
    ...(plan ? { plan: subscription ? `${subscription.product} ${plan} Subscription` : plan } : {}),
    usageLimits: {
      ...(quota?.status === "unreadable"
        ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
        : makeUsageLimits({ checkedAt, windows })),
      ...(blocked.length ? { notice: `${blocked.join(", ")}: blocked` } : {}),
      ...(keyIsTelling ? { credentialFingerprint: `${provider}:${key}` } : {}),
    },
  };
}

/** The accounts lume listed last, and whether it could not be asked again since. */
export interface LumeAccounts {
  readonly rows: ReadonlyArray<AccountRow>;
  readonly at: string;
  readonly failed: boolean;
}

/** The accounts as T3 shows them, their services named by the catalogue's provider labels. */
export function lumeUsageLimitAccounts(
  { rows, at, failed }: LumeAccounts,
  providers: ReadonlyMap<string, string> | undefined,
): ReadonlyArray<UsageLimitSourceAccount> {
  // A login that is signed out or has to sign in again serves nothing on this machine.
  const usable = rows.filter(({ state }) => state !== "signed-out" && state !== "needs-sign-in");
  return usable.map((row) => {
    const account = accountLimits(row, at, providers);
    if (!failed) return account;
    const { credentialFingerprint } = account.usageLimits;
    return {
      ...account,
      usageLimits: {
        ...makeUnavailableUsageLimits({ checkedAt: at, reason: "probeFailed" }),
        ...(credentialFingerprint ? { credentialFingerprint } : {}),
      },
    };
  });
}

const topics = [ACCOUNTS_TOPIC];

/**
 * The one reader of lume's accounts. It lists them on each new Client, when asked and after each
 * change: a change invalidates the paged listing, also when a login disappears or the feed resets.
 */
export const makeLumeAccountReader = Effect.fnUntraced(function* (
  connect: () => Promise<ConnectedClient>,
  publish: (accounts: LumeAccounts) => Effect.Effect<void>,
) {
  const wake = yield* Queue.sliding<void>(1);
  /** The listing under way, or asked for. */
  let listing: Deferred.Deferred<void> | undefined;
  let rows: ReadonlyArray<AccountRow> = [];
  const show = (failed: boolean) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => publish({ rows, at: DateTime.formatIso(now), failed })),
    );

  /** Lists every page. Gives where its changes can be watched from, if lume can tell. */
  const list = Effect.gen(function* () {
    const client = yield* lumeCall("client", connect);
    // This listing also answers what woke the reader while it connected.
    yield* Queue.clear(wake);
    let page = yield* lumeCall("host.list", () => client.host.list({ topics }));
    const after = page.cursor;
    const items = [...page.items];
    while (page.next !== undefined) {
      const next = page.next;
      page = yield* lumeCall("host.list", () => client.host.list({ topics, page: next }));
      items.push(...page.items);
    }
    rows = items
      .filter(({ key }) => key.startsWith("account:"))
      .map(({ value }) => value as unknown as AccountRow);
    const status = items.find(({ key }) => key === ACCOUNTS_STATUS_KEY)?.value as
      | AccountStatus
      | undefined;
    yield* show(status?.available === false);
    return after === undefined ? undefined : { client, after };
  }).pipe(Effect.catch(() => show(true).pipe(Effect.as(undefined))));

  /** Ends at the first change after a listing; a watch that ends without one never does. */
  const change = ({ client, after }: { client: ConnectedClient; after: string }) =>
    lumeCall("host.watch", async (signal) => {
      for await (const _change of client.host.watch({ topics, after, signal })) return true;
      return false;
    }).pipe(
      Effect.catch(() => show(true).pipe(Effect.as(false))),
      Effect.flatMap((changed) => (changed ? Effect.void : Effect.never)),
    );

  yield* Effect.gen(function* () {
    let watched: { client: ConnectedClient; after: string } | undefined;
    while (true) {
      yield* watched ? Effect.raceFirst(Queue.take(wake), change(watched)) : Queue.take(wake);
      listing ??= Deferred.makeUnsafe<void>();
      watched = yield* list;
      const done = listing;
      listing = undefined;
      yield* Deferred.succeed(done, undefined);
    }
  }).pipe(Effect.forkScoped);

  return {
    /** Lists the accounts of a Client that just opened. */
    clientOpened: Queue.offer(wake, undefined).pipe(Effect.asVoid),
    refresh: Effect.suspend(() => {
      if (listing === undefined) {
        listing = Deferred.makeUnsafe<void>();
        Queue.offerUnsafe(wake, undefined);
      }
      return Deferred.await(listing);
    }),
  };
});
