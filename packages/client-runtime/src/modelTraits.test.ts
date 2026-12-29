import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getPromptControlledTraits,
  getTraitSelectChange,
} from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });

  it("keeps the Fast indicator when a custom preset's tier labels are translated", () => {
    const display = buildTraitsTriggerDisplay({
      descriptors: [
        {
          id: "serviceTier",
          label: "Velocidad",
          type: "select",
          options: [
            { id: "default", label: "Estándar", isDefault: true },
            { id: "fast", label: "Rápido" },
          ],
          currentValue: "fast",
        },
      ],
      primarySelectDescriptorId: null,
      ultrathinkPromptControlled: false,
    });

    expect(display).toMatchObject({ label: "Rápido", speedIcon: "fast" });
  });
});

describe("getTraitSelectChange", () => {
  const select = (id: string, values: ReadonlyArray<string>, currentValue: string) =>
    ({
      id,
      label: id,
      type: "select",
      options: values.map((value) => ({ id: value, label: value })),
      currentValue,
    }) satisfies Extract<ProviderOptionDescriptor, { type: "select" }>;
  // An agent's descriptors carry a fresh session's values, which the picker shows as current.
  const optionDescriptors = [
    select("preset", ["max", "lean"], "max"),
    select("effort", ["low", "high"], "high"),
  ];
  const change = (
    selections: ReadonlyArray<{ id: string; value: string }>,
    id: string,
    value: string,
    onlyPinned = true,
  ) => {
    const descriptors = getProviderOptionDescriptors({ caps: { optionDescriptors }, selections });
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    if (descriptor?.type !== "select") throw new Error(`no select ${id}`);
    return getTraitSelectChange(
      {
        ...getPromptControlledTraits(descriptors, ""),
        descriptors,
        pinned: onlyPinned ? selections : undefined,
      },
      descriptor,
      "",
      value,
    )?.modelOptions;
  };

  it("saves every option shown unless told which are pinned", () => {
    expect(change([], "preset", "lean", false)).toEqual([
      { id: "preset", value: "lean" },
      { id: "effort", value: "high" },
    ]);
  });

  it("pins the edited option and keeps existing pins, never a value it only showed", () => {
    expect(change([], "preset", "lean")).toEqual([{ id: "preset", value: "lean" }]);
    expect(change([{ id: "effort", value: "low" }], "preset", "lean")).toEqual([
      { id: "preset", value: "lean" },
      { id: "effort", value: "low" },
    ]);
  });
});
