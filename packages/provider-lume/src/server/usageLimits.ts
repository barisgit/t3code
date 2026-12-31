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
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { LUME_PROVIDER } from "./errors.ts";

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

/** A watch invalidates the paged listing, including when a login disappears or the feed resets. */
export function lumeUsageAccounts(
  connect: () => Promise<ConnectedClient>,
  providers: () => ReadonlyMap<string, string> | undefined,
) {
  // One stream per adapter, restarted by catalogue and provider refreshes.
  let accounts: UsageLimitSourceAccount[] = [];
  return Stream.callback<readonly UsageLimitSourceAccount[]>((queue) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.promise(async (signal) => {
        const topics = [ACCOUNTS_TOPIC];
        try {
          const client = await connect();
          while (!signal.aborted) {
            const rows: UsageLimitSourceAccount[] = [];
            let page = await client.host.list({ topics });
            const after = page.cursor;
            for (;;) {
              for (const item of page.items) {
                if (item.key.startsWith("account:"))
                  rows.push(accountLimits(item.value as unknown as AccountRow, now, providers()));
              }
              if (page.next === undefined) break;
              page = await client.host.list({ topics, page: page.next });
            }
            if (signal.aborted) return;
            // Notices have no reveal control. Number repeated labels in the same order as the list.
            const counts = new Map<string, number>();
            accounts = rows.map((row) => {
              const name = row.label!;
              const number = (counts.get(name) ?? 0) + 1;
              counts.set(name, number);
              return number > 1 || rows.some((other) => other !== row && other.label === name)
                ? { ...row, label: `${name} ${number}` }
                : row;
            });
            Queue.offerUnsafe(queue, accounts);
            if (after === undefined) break;
            let changed = false;
            for await (const _change of client.host.watch({ topics, after, signal })) {
              changed = true;
              break;
            }
            if (!changed) break;
          }
        } catch {
          if (signal.aborted) return;
          Queue.offerUnsafe(
            queue,
            accounts.map((account) => ({
              ...account,
              usageLimits: makeUnavailableUsageLimits({ checkedAt: now, reason: "probeFailed" }),
            })),
          );
        } finally {
          Queue.endUnsafe(queue);
        }
      }).pipe(Effect.forkScoped);
    }),
  );
}
