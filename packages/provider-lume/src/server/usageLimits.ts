import type { ConnectedClient } from "@repo/session-client";
import { ACCOUNTS_TOPIC, type AccountRow } from "@repo/session-model";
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

function accountLimits(
  { accountId, provider, label, plan, quota }: AccountRow,
  now: string,
): UsageLimitSourceAccount {
  const checkedAt =
    quota?.at === undefined ? now : DateTime.formatIso(DateTime.makeUnsafe(quota.at));
  const windows: ServerProviderUsageWindow[] = [];
  if (quota && quota.status !== "unreadable") {
    for (const { id, usedFraction, resetsAt, durationMinutes, meter } of quota.windows) {
      if (usedFraction === undefined || !Number.isFinite(usedFraction)) continue;
      windows.push({
        id,
        label: meter || id,
        kind: durationMinutes === 10080 ? "weekly" : durationMinutes === 300 ? "session" : "other",
        usedPercent: clampPercent(usedFraction * 100),
        ...(durationMinutes === undefined ? {} : { windowDurationMins: durationMinutes }),
        ...(resetsAt === undefined
          ? {}
          : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)) }),
      });
    }
  }
  return {
    id: accountId,
    driver: LUME_PROVIDER,
    label: `${provider} · ${label}`,
    ...(plan ? { plan } : {}),
    usageLimits: windows.length
      ? makeUsageLimits({ checkedAt, windows })
      : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
  };
}

/** A watch invalidates the paged listing, including when a login disappears or the feed resets. */
export const lumeUsageAccounts = (connect: () => Promise<ConnectedClient>) =>
  Stream.callback<readonly UsageLimitSourceAccount[]>((queue) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.promise(async (signal) => {
        const topics = [ACCOUNTS_TOPIC];
        let accounts: UsageLimitSourceAccount[] = [];
        try {
          const client = await connect();
          while (!signal.aborted) {
            const rows: UsageLimitSourceAccount[] = [];
            let page = await client.host.list({ topics });
            const after = page.cursor;
            for (;;) {
              for (const item of page.items) {
                if (item.key.startsWith("account:"))
                  rows.push(accountLimits(item.value as unknown as AccountRow, now));
              }
              if (page.next === undefined) break;
              page = await client.host.list({ topics, page: page.next });
            }
            accounts = rows;
            Queue.offerUnsafe(queue, rows);
            if (after === undefined) break;
            let changed = false;
            for await (const _change of client.host.watch({ topics, after, signal })) {
              changed = true;
              break;
            }
            if (!changed) break;
          }
        } catch {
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
