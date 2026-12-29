import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { createStore } from "zustand";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { NativeSelectionContext } from "./nativeSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerControlsBar } from "./ComposerControlsBar";

it("shows the live native role and sends only the level clicked in the picker", async () => {
  const instanceId = ProviderInstanceId.make("local-lume");
  const driver = ProviderDriverKind.make("lume");
  const environmentId = EnvironmentId.make("environment");
  const head = { model: "test/astra", thinking: "high", color: "sky" };
  const models: readonly ServerProviderModel[] = [
    {
      slug: "default",
      name: "Auto",
      isCustom: false,
      isDefault: true,
      capabilities: {
        optionDescriptors: [
          {
            type: "select",
            id: "preset",
            label: "Preset",
            options: [
              { id: "@inherit", label: "Session preset", isDefault: true },
              { id: "max", label: "Max" },
            ],
          },
          {
            type: "select",
            id: "role",
            label: "Role",
            options: [
              { id: "@inherit", label: "Preset root", isDefault: true },
              { id: "main", label: "Main" },
              { id: "reviewer", label: "Reviewer" },
            ],
          },
          {
            type: "select",
            id: "thinking",
            label: "Thinking",
            options: [
              { id: "@inherit", label: "Auto", isDefault: true },
              { id: "low", label: "low" },
              { id: "high", label: "high" },
            ],
          },
        ],
      },
      lumeChoices: {
        openingPreset: "max",
        presets: [{ id: "max", name: "Max", role: "main", ...head }],
        roles: [
          { id: "main", name: "Main", preset: "max", ...head },
          { id: "reviewer", name: "Reviewer", preset: "other" },
        ],
      },
    },
  ];
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        ...models,
        {
          slug: "test/astra",
          name: "Astra",
          isCustom: false,
          capabilities: models[0]!.capabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = [
    { id: "preset", value: "max" },
    { id: "role", value: "main" },
    { id: "thinking", value: "high" },
  ];
  const selection = { instanceId, model: "test/astra", options };
  const edit = vi.fn();
  const modelPickerOpen = createStore(() => false);
  function Footer() {
    return (
      <div className="flex w-full bg-background">
        <ComposerControlsBar
          picker={{ resolved: selection, autoModel: true, autoThinking: false, preview: false }}
          workspaceCwd={null}
          onAddProvider={() => {}}
          environmentId={environmentId}
          routeKind="server"
          routeThreadRef={{ environmentId, threadId: ThreadId.make("thread") }}
          draftId={null}
          selectedProvider={driver}
          selectedInstanceId={instanceId}
          selectedModel="test/astra"
          selectedProviderModels={entries[0]!.models}
          composerModelOptions={{ [instanceId]: options }}
          reportedModelSelection={selection}
          promptUltrathink="none"
          onPromptEdit={vi.fn()}
          effortDisplay="label"
          permissionsShownInStrip
          compatibleRuntimeMode="full-access"
          defaultRuntimeMode="full-access"
          compatibleRuntimeModeOptions={[]}
          handleRuntimeModeChange={vi.fn()}
          composerControlsCollapsed={false}
          composerControlsHidden={false}
          restingHiddenBlockCount={0}
          iconOnlyBlockCount={0}
          showProviderUnavailable={false}
          providerSetupInstanceId={undefined}
          onOpenProviderSetup={vi.fn()}
          providerCatalogPending={false}
          isSendBusy={false}
          multipleModelsEnabled={false}
          multipleModelSelections={null}
          onMultipleModelSelectionsChange={vi.fn()}
          selectedModelSelection={selection}
          onProviderModelSelect={vi.fn()}
          activeThreadModelSelection={null}
          selectedModelForPickerWithCustomFallback="default"
          lockedProvider={null}
          lockedContinuationGroupKey={null}
          providerInstanceEntries={entries}
          keybindings={[]}
          modelOptionsByInstance={
            new Map([
              [
                instanceId,
                getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entries[0]!, "test/astra"),
              ],
            ])
          }
          terminalOpen={false}
          modelPickerOpen={modelPickerOpen}
          modelPickerIconClassName={undefined}
          getModelDisabledReason={() => null}
        />
      </div>
    );
  }
  await using screen = await render(
    <NativeSelectionContext value={edit}>
      <Footer />
    </NativeSelectionContext>,
  );
  const button = screen.getByRole("button", { name: /Max.*Main.*Astra.*high/ });
  await expect.element(button).toBeVisible();
  const role = screen.getByText("Main", { exact: true });
  await expect.element(role).toBeVisible();
  const color = (text: string) =>
    getComputedStyle(screen.getByText(text, { exact: true }).element()).color;
  const light = color("Main");
  expect(light).not.toBe(getComputedStyle(button.element()).color);
  expect(color("Max")).toBe(light);
  expect(new Set([light, color("Auto (Astra)"), color("high")]).size).toBe(3);
  const wasDark = document.documentElement.classList.contains("dark");
  document.documentElement.classList.add("dark");
  try {
    await expect.poll(() => color("Main")).not.toBe(light);
  } finally {
    document.documentElement.classList.toggle("dark", wasDark);
  }
  await expect.element(screen.getByText("Auto (Astra)", { exact: true })).toBeVisible();
  await button.click();
  expect(edit).not.toHaveBeenCalled();
  await page.getByText("low", { exact: true }).click();
  expect(edit.mock.calls).toEqual([["thinking", "low"]]);
  await page
    .getByRole("radiogroup", { name: "Thinking" })
    .getByText("Auto", { exact: true })
    .click();
  expect(edit.mock.calls.at(-1)).toEqual(["thinking", "@inherit"]);
  await page.getByRole("button", { name: /^Role.*Main/ }).click();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Main", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Reviewer", { exact: true })).not.toBeInTheDocument();
});
