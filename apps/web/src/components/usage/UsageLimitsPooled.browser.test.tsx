import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

it("calls an account without a name by its provider, not by the driver's id", async () => {
  const { displayName: _, ...unnamed } = claude("claudeAgent", 31, "2026-01-03T00:00:00.000Z");
  const providers = [{ ...unnamed, auth: { status: "authenticated" as const } }];
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );
  const [segment] = screen.container.querySelectorAll("button[aria-label*='% left']");
  expect(segment?.getAttribute("aria-label")).toMatch(/^Claude: 69% left/);
});

it("shows lume's accounts in their own service's section, joined with T3's own login", async () => {
  const own = claude("claudeAgent", 31, "2026-01-03T00:00:00.000Z");
  const lume = ProviderDriverKind.make("lume");
  const machine = (label: string, ...providers: readonly object[]) =>
    [
      EnvironmentId.make(label.toLowerCase()),
      { entry: { target: { label } }, serverConfig: { providers } },
    ] as const;
  const listing = {
    ...claude("lume", 0, "2026-01-03T00:00:00.000Z"),
    driver: lume,
    displayName: "lume",
    auth: { status: "unknown" },
    usageLimits: undefined,
    usageLimitAccounts: [
      {
        id: "acc_claude",
        driver: own.driver,
        email: "work@example.com",
        plan: "Claude Max 20x Subscription",
        label: "personal",
        usageLimits: own.usageLimits!,
      },
      {
        id: "acc_router",
        driver: lume,
        service: { id: "openrouter", label: "OpenRouter" },
        label: "sk-…1234",
        usageLimits: { ...own.usageLimits!, credentialFingerprint: "openrouter:sk-…1234" },
      },
      {
        id: "env:acc_unread",
        driver: lume,
        service: { id: "xai", label: "xAI" },
        usageLimits: { checkedAt: own.usageLimits!.checkedAt, windows: [] },
      },
    ],
  };
  const signedIn = {
    ...own,
    auth: {
      status: "authenticated",
      email: "work@example.com",
      label: "Claude Max Subscription",
    },
  };
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            machine("Laptop", signedIn, listing),
            machine("Builder", listing),
          ]) as unknown as Parameters<typeof UsageLimitsPooled>[0]["presentations"]
        }
      />
    </RegistryContext.Provider>,
  );
  const headings = [...screen.container.querySelectorAll("h2")].map((h) => h.textContent);
  expect(headings).toEqual(["Claude", "lume · OpenRouter"]);
  // A lone account's bar has no room for its name, so the heading gives it.
  expect(screen.container.textContent).toContain("Claudepersonal");
  expect(screen.container.querySelectorAll("button[aria-label*='% left']")).toHaveLength(2);
  expect(screen.container.textContent).not.toMatch(/work@example\.com|acc_|Could not read/);
});

it("keeps the provider visible while the Lume composer masks the login until revealed", async () => {
  const { usageLimits } = claude("lume", 31, "2026-01-03T00:00:00.000Z");
  const banner = usageLimitsBannerItem(
    "usage",
    {
      createdAt: usageLimits!.checkedAt,
      notices: [],
      accounts: [
        {
          id: "acc_codex1",
          label: "Codex",
          driver: ProviderDriverKind.make("codex"),
          email: "work@example.com",
          limits: usageLimits!,
        },
      ],
    },
    EnvironmentId.make("local"),
    () => {},
  );
  await using screen = await render(<>{banner.description}</>);
  expect(screen.container.textContent).toContain("Codex");
  expect(screen.container.textContent).not.toContain("work@example.com");
  await screen.getByRole("button", { name: "Toggle account label visibility" }).click();
  expect(screen.container.textContent).toContain("work@example.com");
});
