import type { ConnectedClient } from "@repo/session-client";
import type {
  CatalogueModel,
  ModelsItem,
  PresetChoice,
  RoleChoice,
  SessionSelect,
} from "@repo/session-model";
import type { ModelCapabilities, ModelSelection, ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";

/** T3's label for keeping what the Session runs: it sends no selection. */
const LUME_DEFAULT_MODEL = "default";
const THINKING_OPTION = "thinking";
const PRESET_PREFIX = "preset:";
const ROLE_PREFIX = "role:";

/** A parentless role as it resolves under `preset`, or with no preset when the host has none. */
export type LumeRoleChoice = RoleChoice & { readonly preset?: string };

/**
 * What a picker lists from the host, the same for every thread: its models, its presets, and each
 * preset's parentless roles.
 */
export interface LumeCatalog {
  readonly models: ReadonlyArray<CatalogueModel>;
  readonly presets: ReadonlyArray<PresetChoice>;
  readonly roles: ReadonlyArray<LumeRoleChoice>;
}

/** The parts of `sessions.select` a picker entry chooses; the Session is added when applied. */
export type LumeSelect = Omit<SessionSelect, "session">;

const MODELS_PAGES = 20;

/**
 * Reads the host's model catalogue (the `models` host-data topic) and its role catalogue under
 * each preset. A host without either lists none of it, so the picker keeps Default and the custom
 * models.
 */
export async function readLumeCatalog(client: ConnectedClient): Promise<LumeCatalog> {
  const models: Array<CatalogueModel> = [];
  let page: string | undefined;
  try {
    for (let read = 0; read < MODELS_PAGES; read += 1) {
      const listed = await client.host.list({
        topics: ["models"],
        ...(page === undefined ? {} : { page }),
      });
      for (const item of listed.items) {
        const value = item.value as ModelsItem;
        if (value?.kind === "model") models.push(value);
      }
      page = listed.next;
      if (page === undefined) break;
    }
  } catch {
    // A host that publishes no models leaves the picker to Default and the custom models.
  }
  const catalogue = (preset?: string) =>
    client.roles
      .catalogue(preset === undefined ? {} : { preset })
      .catch(() => ({ roles: [], presets: [] }));
  const { presets, roles } = await catalogue();
  if (presets.length === 0) return { models, presets, roles };
  const underPresets = await Promise.all(
    presets.map(async ({ id: preset }) =>
      (await catalogue(preset)).roles.map((role) => ({ ...role, preset })),
    ),
  );
  return { models, presets, roles: underPresets.flat() };
}

const thinkingCapabilities = (levels: ReadonlyArray<string>): ModelCapabilities =>
  createModelCapabilities({
    optionDescriptors:
      levels.length === 0
        ? []
        : [
            {
              id: THINKING_OPTION,
              label: "Thinking",
              type: "select",
              options: levels.map((level) => ({ id: level, label: level })),
            },
          ],
  });

const NO_OPTIONS = thinkingCapabilities([]);

/**
 * The catalogue model a spec names. A role or preset names a model spec, which may end in one of
 * the model's thinking levels (`provider/model#low`).
 */
const catalogueModelOf = (catalog: LumeCatalog | undefined, spec: string | undefined) =>
  catalog?.models.find(
    (entry) =>
      spec === entry.ref ||
      entry.thinking.some(
        (level) => spec === `${entry.ref}#${level}` || spec === `${entry.ref}:${level}`,
      ),
  );

/** The thinking levels of the model a preset or role starts with, when the catalogue has it. */
const levelsOf = (catalog: LumeCatalog, spec: string | undefined) =>
  catalogueModelOf(catalog, spec)?.thinking ?? [];

/**
 * Picker entries: Default, the presets and parentless roles, then the models, each with the
 * thinking levels of the model it runs. The picker has no sections, so each entry's tag (the
 * row's muted `subProvider` text) says what it is: a preset, a role, or a model's provider.
 */
export function lumeProviderModels(catalog: LumeCatalog | undefined): Array<ServerProviderModel> {
  const entries: Array<ServerProviderModel> = [
    {
      slug: LUME_DEFAULT_MODEL,
      name: "lume default",
      isCustom: false,
      isDefault: true,
      capabilities: NO_OPTIONS,
    },
  ];
  if (catalog === undefined) return entries;
  for (const preset of catalog.presets)
    entries.push({
      slug: `${PRESET_PREFIX}${preset.id}`,
      name: preset.name,
      subProvider: "preset",
      isCustom: false,
      capabilities: thinkingCapabilities(levelsOf(catalog, preset.model)),
    });
  // A role's slug names its preset, so choosing it applies that preset too.
  for (const role of catalog.roles)
    entries.push({
      slug: `${ROLE_PREFIX}${role.preset === undefined ? "" : `${role.preset}/`}${role.id}`,
      name: role.name,
      subProvider: role.preset === undefined ? "role" : `${role.preset} role`,
      isCustom: false,
      capabilities: thinkingCapabilities(levelsOf(catalog, role.model)),
    });
  for (const model of catalog.models)
    entries.push({
      slug: model.ref,
      name: model.name,
      subProvider: model.provider,
      isCustom: false,
      capabilities: thinkingCapabilities(model.thinking),
    });
  return entries.filter((entry) => entry.slug.trim() !== "" && entry.name.trim() !== "");
}

/** A custom model's options: every thinking level the catalogue knows, since lume checks them. */
export function lumeCustomModelCapabilities(catalog: LumeCatalog | undefined): ModelCapabilities {
  const levels = new Set(catalog?.models.flatMap((model) => model.thinking) ?? []);
  return thinkingCapabilities([...levels]);
}

/**
 * What `selection` asks lume to run, or undefined for Default, which keeps the Session's own
 * selection. A role slug may name the preset it was listed under (`role:<preset>/<role>`); a slug
 * that names no preset or role is a model reference (`provider/model`).
 */
export function lumeSelect(selection: ModelSelection): LumeSelect | undefined {
  const thinking = getModelSelectionStringOptionValue(selection, THINKING_OPTION);
  const level = thinking === undefined ? {} : { thinking };
  const slug = selection.model;
  if (slug === LUME_DEFAULT_MODEL) return undefined;
  if (slug.startsWith(PRESET_PREFIX)) return { preset: slug.slice(PRESET_PREFIX.length), ...level };
  if (slug.startsWith(ROLE_PREFIX)) {
    const choice = slug.slice(ROLE_PREFIX.length);
    const at = choice.indexOf("/");
    return at === -1
      ? { role: choice, ...level }
      : { preset: choice.slice(0, at), role: choice.slice(at + 1), ...level };
  }
  return { model: slug, ...level };
}

/** A recorded or running selection as the choice that restores it. */
export const lumeRecordedSelect = (
  selection: Pick<LumeSelect, "thinking" | "preset" | "role"> & { readonly model: string },
): LumeSelect => ({
  model: selection.model,
  ...(selection.thinking === undefined ? {} : { thinking: selection.thinking }),
  ...(selection.preset === undefined ? {} : { preset: selection.preset }),
  ...(selection.role === undefined ? {} : { role: selection.role }),
});

export const sameLumeSelect = (left: LumeSelect | undefined, right: LumeSelect | undefined) =>
  left?.model === right?.model &&
  left?.preset === right?.preset &&
  left?.role === right?.role &&
  left?.thinking === right?.thinking;

/** The model a selection starts with, as far as the catalogue tells: for display and context. */
export function lumeSelectedModel(
  catalog: LumeCatalog | undefined,
  select: LumeSelect,
): CatalogueModel | undefined {
  const spec =
    select.model ??
    (select.role === undefined
      ? catalog?.presets.find((preset) => preset.id === select.preset)?.model
      : catalog?.roles.find((role) => role.id === select.role && role.preset === select.preset)
          ?.model);
  return catalogueModelOf(catalog, spec);
}
