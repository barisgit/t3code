import type { SessionChoice, SessionModelsResult } from "@repo/protocol";
import type { ModelCapabilities, ModelSelection, ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";

/** T3's label for the selection the Session had when T3 opened it; never sent to lume. */
const LUME_DEFAULT_MODEL = "default";
const LUME_THINKING_OPTION = "thinking";
const ROLE_PREFIX = "role:";

/** What a Session runs as, in the terms `session.choose` applies, in that order. */
export interface LumeSelection {
  readonly role?: { readonly preset: string; readonly role: string };
  readonly model?: string;
  readonly thinking?: string;
}

export type LumeModelTarget =
  | { readonly kind: "default" }
  | { readonly kind: "role"; readonly preset: string; readonly role: string }
  | { readonly kind: "model"; readonly model: string };

const lumeRoleSlug = (preset: string, role: string) => `${ROLE_PREFIX}${preset}/${role}`;

export function parseLumeModelSlug(slug: string): LumeModelTarget {
  if (slug === LUME_DEFAULT_MODEL) return { kind: "default" };
  if (slug.startsWith(ROLE_PREFIX)) {
    const pair = slug.slice(ROLE_PREFIX.length);
    const separator = pair.indexOf("/");
    if (separator > 0 && separator < pair.length - 1) {
      return { kind: "role", preset: pair.slice(0, separator), role: pair.slice(separator + 1) };
    }
  }
  return { kind: "model", model: slug };
}

export const lumeThinkingOption = (selection: ModelSelection) =>
  getModelSelectionStringOptionValue(selection, LUME_THINKING_OPTION);

/** The choices that apply `selection` from any state, in the order lume needs them. */
export function lumeSelectionChoices(selection: LumeSelection): ReadonlyArray<SessionChoice> {
  return [
    ...(selection.role === undefined ? [] : [{ kind: "role" as const, ...selection.role }]),
    ...(selection.model === undefined ? [] : [{ kind: "model" as const, model: selection.model }]),
    ...(selection.thinking === undefined
      ? []
      : [{ kind: "thinking" as const, level: selection.thinking }]),
  ];
}

/** Whether both run as the same preset/role pair and model, whatever their thinking. */
export const sameLumeTarget = (left: LumeSelection, right: LumeSelection) =>
  left.role?.preset === right.role?.preset &&
  left.role?.role === right.role?.role &&
  left.model === right.model;

export const sameLumeSelection = (left: LumeSelection, right: LumeSelection) =>
  sameLumeTarget(left, right) && left.thinking === right.thinking;

export function lumeCustomModelCapabilities(
  catalog: SessionModelsResult | undefined,
): ModelCapabilities {
  const levels = catalog?.thinking?.levels ?? [];
  return createModelCapabilities({
    optionDescriptors:
      levels.length === 0
        ? []
        : [
            {
              id: LUME_THINKING_OPTION,
              label: "Thinking",
              type: "select",
              options: levels.map((level) => ({
                id: level,
                label: level,
                ...(level === catalog?.thinking?.current ? { isDefault: true } : {}),
              })),
            },
          ],
  });
}

/**
 * Picker entries from the latest catalog a live Session reported: Default, the preset/role pairs,
 * then the models. Thinking levels are the reporting Session's; lume refuses one a model lacks.
 */
export function lumeProviderModels(
  catalog: SessionModelsResult | undefined,
): ReadonlyArray<ServerProviderModel> {
  const capabilities = lumeCustomModelCapabilities(catalog);
  return [
    {
      slug: LUME_DEFAULT_MODEL,
      name: "lume default",
      isCustom: false,
      isDefault: true,
      capabilities,
    },
    ...(catalog?.roles ?? []).map((pair) => ({
      slug: lumeRoleSlug(pair.preset, pair.role),
      name: `${pair.preset} / ${pair.role}`,
      isCustom: false,
      capabilities,
    })),
    ...(catalog?.choices ?? []).map((choice) => ({
      slug: choice.ref,
      name: choice.name,
      subProvider: choice.provider,
      isCustom: false,
      capabilities,
    })),
  ].filter((model) => model.slug.trim() !== "" && model.name.trim() !== "");
}

export function lumeContextWindow(
  catalog: SessionModelsResult | undefined,
  model: string | null | undefined,
): number | undefined {
  if (!model) return undefined;
  return catalog?.choices.find((choice) => choice.ref === model)?.contextWindow;
}
