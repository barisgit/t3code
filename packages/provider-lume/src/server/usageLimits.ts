import type { ConnectedClient } from "@repo/session-client";
import { ACCOUNTS_TOPIC, type AccountQuotaWindow, type AccountRow } from "@repo/session-model";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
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

function accountLimits(
  { accountId, provider, label, plan, quota }: AccountRow,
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
      windows.push({
        id,
        label,
        kind: durationOf(durationMinutes).kind,
        usedPercent: clampPercent(usedFraction * 100),
        ...(durationMinutes === undefined ? {} : { windowDurationMins: durationMinutes }),
        ...(resetsAt === undefined
          ? {}
          : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)) }),
      });
    }
  }
  const notice = blocked.length ? `${blocked.join(", ")}: blocked` : undefined;
  // An unnamed login's host label ends in its internal account id.
  const login = label.endsWith(` ${accountId}`) ? label.slice(0, -accountId.length).trim() : label;
  const email = login.includes("@") ? login : undefined;
  const name = providers?.get(provider) ?? (login !== label && !email ? login : provider);
  return {
    id: accountId,
    driver: LUME_PROVIDER,
    label:
      email || login !== label || login === accountId || login === name
        ? name
        : `${name} · ${login}`,
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    usageLimits: windows.length
      ? { ...makeUsageLimits({ checkedAt, windows }), ...(notice ? { notice } : {}) }
      : makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          ...(notice ? { message: notice } : {}),
        }),
  };
}

/** The accounts lume listed last, and whether it could not be asked again since. */
export interface LumeAccounts {
  readonly rows: ReadonlyArray<AccountRow>;
  readonly at: string;
  readonly failed: boolean;
}

/** The accounts as T3 shows them, named by the catalogue's provider labels. */
export function lumeUsageLimitAccounts(
  { rows, at, failed }: LumeAccounts,
  providers: ReadonlyMap<string, string> | undefined,
): ReadonlyArray<UsageLimitSourceAccount> {
  const accounts = rows.map((row) => accountLimits(row, at, providers));
  // Notices have no reveal control. Number repeated labels in the same order as the list.
  const counts = new Map<string, number>();
  return accounts.map((account) => {
    const name = account.label!;
    const number = (counts.get(name) ?? 0) + 1;
    counts.set(name, number);
    return {
      ...account,
      label:
        number > 1 || accounts.some((other) => other !== account && other.label === name)
          ? `${name} ${number}`
          : name,
      ...(failed
        ? { usageLimits: makeUnavailableUsageLimits({ checkedAt: at, reason: "probeFailed" }) }
        : {}),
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
    yield* show(false);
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
