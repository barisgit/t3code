import type {
  ModelCapabilities,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PickerSelection } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/server";

// Keep the durable model id used by existing threads and project defaults.
export const LUME_AUTO = "default";
export const INHERIT = "@inherit";

/** The choices a lume picker offers, in menu order, each with what its inherit entry says. */
export const LUME_OPTIONS = [
  { id: "preset", label: "Preset", inherit: "Choose preset" },
  { id: "role", label: "Role", inherit: "Choose role" },
  { id: "thinking", label: "Thinking", inherit: "Auto" },
] as const;

/** Older threads encoded a preset or a preset/role pair in the model slug. */
export function normalizeLumeSelection(selection: ModelSelection): ModelSelection {
  const { model } = selection;
  if (!model.startsWith("preset:") && !model.startsWith("role:")) return selection;
  const role = model.startsWith("role:");
  const choice = model.slice(role ? 5 : 7);
  const at = choice.indexOf("/");
  const options = [...(selection.options ?? [])];
  if ((!role || at !== -1) && !options.some((o) => o.id === "preset"))
    options.push({ id: "preset", value: role ? choice.slice(0, at) : choice });
  if (role && !options.some((o) => o.id === "role"))
    options.push({ id: "role", value: choice.slice(at + 1) });
  return { ...selection, model: LUME_AUTO, options };
}

/** A model change does not recall a different thread's preset or role from per-model memory. */
export function switchLumeModel(
  current: ModelSelection,
  model: string,
  caps: ModelCapabilities | null | undefined,
): ModelSelection {
  const thinking = caps?.optionDescriptors?.find((descriptor) => descriptor.id === "thinking");
  const options = normalizeLumeSelection(current).options?.filter(
    (option) =>
      option.id !== "thinking" ||
      (model === LUME_AUTO && !caps?.optionDescriptors?.length) ||
      (thinking?.type === "select" && thinking.options.some((level) => level.id === option.value)),
  );
  return { instanceId: current.instanceId, model, ...(options?.length ? { options } : {}) };
}

/**
 * What a message to an open session names: `selected`, as the picker shows it, without the model
 * and level lume chooses itself. Until lume says what is chosen (`live`), what T3 `stored` last.
 */
export function sentLumeSelection(
  selected: ModelSelection,
  live: PickerSelection | null | undefined,
  stored: ModelSelection | null | undefined,
): ModelSelection {
  if (!live) return stored?.instanceId === selected.instanceId ? stored : selected;
  if (live.resolved.instanceId !== selected.instanceId) return selected;
  const options = selected.options?.filter(({ id }) => id !== "thinking" || !live.autoThinking);
  return {
    instanceId: selected.instanceId,
    model: live.autoModel ? LUME_AUTO : selected.model,
    ...(options?.length ? { options } : {}),
  };
}

type Options = readonly ProviderOptionSelection[] | null | undefined;

function override(options: Options, id: string) {
  const value = options?.find((option) => option.id === id)?.value;
  return typeof value === "string" && value !== INHERIT ? value : undefined;
}

function lumeScope(models: readonly ServerProviderModel[], options: Options) {
  const catalog = models.find((model) => model.slug === LUME_AUTO)?.lumeChoices;
  const preset = override(options, "preset");
  const root = catalog?.presets.find((choice) => choice.id === preset);
  const roles = catalog?.roles.filter((role) => role.preset === preset);
  // An unknown preset is not the base catalogue. Nor is a failed catalogue read evidence
  // that an explicit role is incompatible: keep the pin for the host to resolve.
  const scopeKnown =
    preset === undefined ? catalog?.presets.length === 0 : !!root && !!roles?.length;
  return { preset, root, roles, scopeKnown };
}

/** Names decorate host facts; a catalogue chain head is not a selection. */
export function describeLumeSelection(
  models: readonly ServerProviderModel[],
  model: string,
  options: Options,
  draft = false,
  automatic?: { autoModel: boolean; autoThinking: boolean },
) {
  const { preset, root, roles } = lumeScope(models, options);
  const role = override(options, "role");
  const selected = roles?.find((choice) => choice.id === role);
  const thinking = override(options, "thinking");
  const name =
    model === LUME_AUTO ? undefined : (models.find((entry) => entry.slug === model)?.name ?? model);
  return {
    preset: root?.name ?? preset,
    presetColor: root?.color,
    role: selected?.name ?? role,
    roleColor: selected?.color,
    model: automatic?.autoModel
      ? name
        ? `Auto (${name})`
        : "Auto"
      : (name ?? (draft ? "Auto" : !preset && !role && !thinking ? "Lume" : undefined)),
    thinking: automatic?.autoThinking && thinking ? `Auto (${thinking})` : thinking,
  };
}

export function lumePickerCapabilities(
  models: readonly ServerProviderModel[],
  caps: ModelCapabilities,
  options: Options,
  draft = false,
): ModelCapabilities {
  const { roles, scopeKnown } = lumeScope(models, options);
  const scoped = scopeKnown ? roles : undefined;
  const catalog = models.find((model) => model.slug === LUME_AUTO)?.lumeChoices;
  const offered = caps.optionDescriptors ?? [];
  // A pin on a kind of choice the catalogue no longer offers at all, such as a preset once the
  // host has none, keeps a menu of its own so it stays shown and can be reset alone.
  const orphaned = LUME_OPTIONS.filter(
    ({ id }) => override(options, id) && !offered.some((descriptor) => descriptor.id === id),
  );
  if (orphaned.length === 0 && caps.optionDescriptors === undefined) return caps;
  const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
    ...LUME_OPTIONS.flatMap(({ id, label, inherit }) => {
      const descriptor = offered.find((candidate) => candidate.id === id);
      if (descriptor) return [descriptor];
      if (!orphaned.some((option) => option.id === id)) return [];
      return [
        {
          id,
          label,
          type: "select" as const,
          options: [{ id: INHERIT, label: inherit, isDefault: true }],
        },
      ];
    }),
    ...offered.filter((descriptor) => !LUME_OPTIONS.some(({ id }) => id === descriptor.id)),
  ];
  return {
    ...caps,
    optionDescriptors: descriptors.map((descriptor) => {
      if (descriptor.type !== "select") return descriptor;
      const pinned = override(options, descriptor.id);
      const choices =
        descriptor.id === "role" && scoped
          ? [
              {
                id: INHERIT,
                label: "Choose role",
                isDefault: true,
              },
              ...scoped.map(({ id, name }) => ({ id, label: name })),
            ]
          : descriptor.options;
      const available =
        draft || descriptor.id === "thinking"
          ? choices
          : choices.filter((choice) => choice.id !== INHERIT);
      // A pin the menu no longer offers stays shown as itself, so a reset is a real change
      // and an edit elsewhere writes it back unchanged instead of the default.
      const missing = pinned && !choices.some((choice) => choice.id === pinned);
      const eligibleElsewhere =
        descriptor.id === "role" && catalog?.roles.some((choice) => choice.id === pinned);
      return available === descriptor.options && !missing
        ? descriptor
        : {
            ...descriptor,
            options: [
              ...available,
              ...(missing
                ? [
                    {
                      id: pinned,
                      label: `${pinned} (${eligibleElsewhere ? "not eligible" : "unavailable"})`,
                    },
                  ]
                : []),
            ],
          };
    }),
  };
}

export function changeLumePreset(
  models: readonly ServerProviderModel[],
  options: Options,
  _draft = false,
) {
  const role = override(options, "role");
  const { roles, scopeKnown } = lumeScope(models, options);
  return role && scopeKnown && roles && !roles.some((choice) => choice.id === role)
    ? options?.filter((option) => option.id !== "role")
    : (options ?? undefined);
}
