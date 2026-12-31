import type { ConnectedClient } from "@repo/session-client";
import type {
  CatalogueModel,
  ModelsItem,
  PresetChoice,
  RoleChoice,
  RunningSelection,
  SessionSelect,
} from "@repo/session-model";
import { modelSelection } from "@repo/session-model";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import { INHERIT, LUME_AUTO, LUME_OPTIONS, normalizeLumeSelection } from "../modelSelection.ts";
import { readLumeSkills } from "./slashCommands.ts";

/** A parentless role as it resolves under `preset`, or with no preset when the host has none. */
export type LumeRoleChoice = RoleChoice & { readonly preset?: string };

/**
 * What a picker lists from the host, the same for every thread: its models, its presets, and each
 * preset's parentless roles.
 */
export interface LumeCatalog {
  readonly models: ReadonlyArray<CatalogueModel>;
  readonly providerLabels?: ReadonlyMap<string, string>;
  readonly presets: ReadonlyArray<PresetChoice>;
  readonly roles: ReadonlyArray<LumeRoleChoice>;
  /** The user's skills by name, for the slash menu. */
  readonly skills: ReadonlyArray<string>;
  /** Whether the host serves `ai.generate`; undefined until it said. */
  readonly generatesText?: boolean | undefined;
  /** Whether the Client it was read on takes context beside a prompt; another one may not. */
  readonly promptContext?: boolean;
}

/** The parts of `sessions.select` a picker entry chooses; the Session is added when applied. */
export type LumeSelect = Omit<SessionSelect, "session">;

const MODELS_PAGES = 20;

/**
 * Reads the host's model catalogue (the `models` host-data topic) and its role catalogue under
 * each preset. A part that cannot be read stays as `last` had it. lume answers a failed read and a
 * catalogue it does not serve alike, so a part never read is empty and the picker keeps Auto and
 * the custom models.
 */
export async function readLumeCatalog(
  client: ConnectedClient,
  last?: LumeCatalog,
): Promise<LumeCatalog> {
  let models: Array<CatalogueModel> = [];
  let providerLabels = new Map<string, string>();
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
        if (value?.kind === "provider") providerLabels.set(value.id, value.label);
      }
      page = listed.next;
      if (page === undefined) break;
    }
  } catch {
    if (last) {
      models = [...last.models];
      providerLabels = new Map(last.providerLabels);
    }
  }
  const [listed, skills, serves] = await Promise.all([
    client.roles.catalogue({}).catch(() => undefined),
    readLumeSkills(client).catch(() => last?.skills ?? []),
    client.extensions.describe().then(
      ({ operations, promptContext }) => ({
        generatesText: operations.some(
          (entry) => entry.contract === "ai" && entry.operation === "generate",
        ),
        promptContext: promptContext === true,
      }),
      () => ({ generatesText: last?.generatesText, promptContext: false }),
    ),
  ]);
  const read = {
    models,
    ...(providerLabels.size ? { providerLabels } : {}),
    skills,
    ...serves,
  };
  if (!listed) return { ...read, presets: last?.presets ?? [], roles: last?.roles ?? [] };
  const { presets, roles } = listed;
  const underPresets = await Promise.all(
    presets.map(({ id: preset }) =>
      client.roles.catalogue({ preset }).then(
        (under): ReadonlyArray<LumeRoleChoice> => under.roles.map((role) => ({ ...role, preset })),
        () => last?.roles.filter((role) => role.preset === preset) ?? [],
      ),
    ),
  );
  return { ...read, presets, roles: [...roles, ...underPresets.flat()] };
}

function capabilities(catalog: LumeCatalog | undefined, levels: ReadonlyArray<string>) {
  const roles = new Map(catalog?.roles.map((role) => [role.id, role]));
  const choices: Record<
    (typeof LUME_OPTIONS)[number]["id"],
    readonly Pick<RoleChoice, "id" | "name">[]
  > = {
    preset: catalog?.presets ?? [],
    role: [...roles.values()],
    thinking: levels.map((id) => ({ id, name: id })),
  };
  return createModelCapabilities({
    optionDescriptors: LUME_OPTIONS.flatMap(({ id, label, inherit }) =>
      choices[id].length === 0
        ? []
        : [
            {
              id,
              label,
              type: "select" as const,
              options: [
                { id: INHERIT, label: inherit, isDefault: true },
                ...choices[id].map((choice) => ({ id: choice.id, label: choice.name })),
              ],
            },
          ],
    ),
  });
}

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

// Send the configured chain heads once, not once per selectable model.
function lumeChoices(catalog: LumeCatalog) {
  const choice = ({ id, name, model, color }: RoleChoice) => {
    const entry = catalogueModelOf(catalog, model);
    const thinking = entry?.thinking.find((level) => model === `${entry.ref}:${level}`);
    return {
      id,
      name,
      ...(color ? { color } : {}),
      ...(thinking && entry ? { model: entry.ref, thinking } : model ? modelSelection(model) : {}),
    };
  };
  return {
    presets: catalog.presets.map((preset) => ({ ...choice(preset), role: preset.role })),
    roles: catalog.roles.map((role) => ({
      ...choice(role),
      ...(role.preset ? { preset: role.preset } : {}),
    })),
  };
}

export function lumeProviderModels(catalog: LumeCatalog | undefined): Array<ServerProviderModel> {
  return [
    {
      slug: LUME_AUTO,
      ...(catalog ? { lumeChoices: lumeChoices(catalog) } : {}),
      name: "Auto",
      isCustom: false,
      isDefault: true,
      capabilities: lumeCustomModelCapabilities(catalog),
    },
    ...(catalog?.models ?? [])
      .filter((model) => model.ref.trim() && model.name.trim())
      .map((model) => ({
        slug: model.ref,
        name: model.name,
        subProvider: model.provider,
        isCustom: false,
        capabilities: capabilities(catalog, model.thinking),
      })),
  ];
}

export function lumeCustomModelCapabilities(catalog: LumeCatalog | undefined): ModelCapabilities {
  return capabilities(catalog, [...new Set(catalog?.models.flatMap((model) => model.thinking))]);
}

/** The context window of the model `spec` names, when the catalogue lists it with one. */
export const lumeContextWindow = (catalog: LumeCatalog | undefined, spec: string | undefined) =>
  catalogueModelOf(catalog, spec)?.contextWindow;

/** The fields picked together: a role belongs to its preset, a level to its model. */
const LUME_CHOICES = [
  ["preset", "role"],
  ["model", "thinking"],
] as const;

/** What a Session showed it runs, as far as a picker entry chooses it. */
export type LumeShown = Pick<
  RunningSelection,
  "model" | "preset" | "role" | "harness" | "thinking"
>;

/**
 * The choices of `raw` the user picked since T3 last sent `before`. One the Session showed in the
 * meantime is no pick: a client repeats what its picker displays, and the Session may have been
 * given another since, inside lume.
 */
export function lumeSelectSince(
  raw: ModelSelection,
  before: ModelSelection,
  shown: ReadonlyArray<LumeShown>,
): LumeSelect {
  const picked = lumeSelect(raw);
  const sent = lumeSelect(before);
  const displayed = shown.map(({ role, harness, ...rest }) => ({ ...rest, role: role ?? harness }));
  const changed = LUME_CHOICES.filter(
    (fields) =>
      fields.some((field) => picked[field] !== undefined && picked[field] !== sent[field]) &&
      !displayed.some((values) =>
        fields.every((field) => picked[field] === undefined || picked[field] === values[field]),
      ),
  ).flat();
  return Object.fromEntries(
    changed.flatMap((field) => (picked[field] === undefined ? [] : [[field, picked[field]]])),
  );
}

export function lumeSelect(raw: ModelSelection): LumeSelect {
  const selection = normalizeLumeSelection(raw);
  const value = (id: string) => {
    const option = getModelSelectionStringOptionValue(selection, id);
    return option === INHERIT ? undefined : option;
  };
  const preset = value("preset");
  const role = value("role");
  const thinking = value("thinking");
  return {
    ...(selection.model === LUME_AUTO ? {} : { model: selection.model }),
    ...(preset === undefined ? {} : { preset }),
    ...(role === undefined ? {} : { role }),
    ...(thinking === undefined ? {} : { thinking }),
  };
}
