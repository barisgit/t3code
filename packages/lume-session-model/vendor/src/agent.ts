import type { Json, JsonObject, Message, TurnResult } from "@repo/data";
import { type CallKind, isCallKind } from "./calls/calls";
import type { NamedCheckout } from "./reads";
import type { Session } from "./session";

/**
 * A prompt that switches the model first: `model`, a reference with its level, applies from the
 * turn this prompt opens and to every turn after it, recorded with the input, so a reopen replays
 * the same switches. Sent as a steer, the switch is recorded at the boundary it joins and applies
 * from the next turn. A host adds switches of its own (`HostPrompt` in `@repo/host-model`): every
 * field but `prompt` is recorded with the switch, so the host reads its own, and a Session no host
 * attached refuses a field it does not read.
 */
export interface AgentPrompt {
	readonly prompt: string | Message;
	readonly model?: string;
}
/** The owner of every entry an agent Session writes itself. */
export const AGENT_OWNER = "agent";

/**
 * The agent entries a reader of the log reads beside the harness: a switch, and a context edit,
 * whose data is a compaction's `{ name, replace, with }`. A switch's data is its request, every
 * field of the prompt but `prompt` (none when it only records a selection), and either
 * `resolved`, the whole `Selection` in force from the next turn, or `refused`, why the request did
 * not resolve, the selection in force staying as it was.
 */
export const AGENT_SWITCH = "switch";
export const AGENT_CONTEXT_EDIT = "context-edit";

/** The version of `Selection` a switch records; a reader refuses any other. */
export const SELECTION_VERSION = 1;

/**
 * What a Session runs from its next turn, resolved whole: the latest `agent`/`switch` entry with
 * `resolved` holds it, and the next turn runs exactly it. `model` is `provider/model` without a
 * level; without `thinking` the model is called with no level, as its provider defaults.
 * `requestedThinking` is the level asked for when the model does not take it and `thinking` stands
 * in, so a later model that takes it gets it back; absent when they are the same. A host
 * Session names the preset it runs under and either the role entry (`role`, its id) or the agent
 * harness (`harness`, its name) it runs; a Session no host attached names its model only.
 */
export type Selection = {
	readonly v: typeof SELECTION_VERSION;
	readonly model: string;
	readonly thinking?: string;
	readonly requestedThinking?: string;
	readonly preset?: string;
	readonly role?: string;
	readonly harness?: string;
};

/**
 * What a Session runs from its next turn as its host resolved it (`Session.running()`): the
 * selection's model, level and the role or harness, without its version, and the
 * resolved fields of the role entry that turn runs, after its preset.
 */
export interface RunningSelection
	extends Pick<Selection, "model" | "thinking" | "role" | "harness" | "preset"> {
	/** Explicit overrides, even when equal to the role defaults. Absent when both follow the role. */
	readonly overrides?: readonly ("model" | "thinking")[];
	/** The skills the role entry selects by name; absent, every skill (and for a harness). */
	readonly skills?: readonly string[];
}

/** The reference a selection runs: its model with its level. */
export function selectedModel(selection: Pick<Selection, "model" | "thinking">): string {
	return selection.thinking === undefined
		? selection.model
		: `${selection.model}#${selection.thinking}`;
}

/** A model reference (`provider/model[#level]`) as a selection's `model` and `thinking`. */
export function modelSelection(ref: string): Pick<Selection, "model" | "thinking"> {
	const at = ref.indexOf("#");
	return at === -1 ? { model: ref } : { model: ref.slice(0, at), thinking: ref.slice(at + 1) };
}

/**
 * A switch's request: its data without `resolved` and `refused`; undefined when it requests
 * nothing.
 */
export function switchRequest(data: JsonObject): JsonObject | undefined {
	const { resolved: _resolved, refused: _refused, ...request } = data;
	return Object.keys(request).length > 0 ? request : undefined;
}

/** Why a switch's request did not resolve, as it recorded; undefined for one that did. */
export function switchRefusal(data: JsonObject): string | undefined {
	return typeof data.refused === "string" ? data.refused : undefined;
}

/**
 * A switch's recorded selection; undefined when it records none. A selection of another version,
 * or one missing its model, is refused, so a damaged record never runs.
 */
export function recordedSelection(data: Json | undefined): Selection | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const value = (data as JsonObject).resolved;
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("A switch's selection is not a record.");
	const { v, model, thinking, requestedThinking, preset, role, harness } = value as JsonObject;
	if (v !== SELECTION_VERSION)
		throw new Error(
			`A switch's selection has version ${String(v)}, which this reader does not read.`,
		);
	if (typeof model !== "string") throw new Error("A switch's selection names no model.");
	const text = (field: Json | undefined) => (typeof field === "string" ? field : undefined);
	return withDefined({
		v,
		model,
		thinking: text(thinking),
		requestedThinking: text(requestedThinking),
		preset: text(preset),
		role: text(role),
		harness: text(harness),
	});
}

/** `selection` without its undefined fields, as a log records it. */
function withDefined(
	selection: {
		readonly [K in keyof Selection]: Selection[K] | undefined;
	},
): Selection {
	return Object.fromEntries(
		Object.entries(selection).filter(([, value]) => value !== undefined),
	) as unknown as Selection;
}

/**
 * The selection the latest switch among `entries` records, read in log order; undefined when none
 * records one.
 */
export function latestSelection(
	entries: readonly { readonly owner: string; readonly kind: string; readonly data?: Json }[],
): Selection | undefined {
	for (let at = entries.length - 1; at >= 0; at -= 1) {
		const entry = entries[at];
		if (entry?.owner !== AGENT_OWNER || entry.kind !== AGENT_SWITCH) continue;
		const selection = recordedSelection(entry.data);
		if (selection) return selection;
	}
	return undefined;
}

/** A level alone keeps the model's provenance. A named choice starts a new chain. */
export function switched(selection: JsonObject, fields: JsonObject): JsonObject {
	const request = switchRequest(fields);
	if (!request) return selection;
	const { model, thinking: _level, ...named } = selection;
	const { agent: _agent, ...withoutAgent } = named;
	const levelOnly = Object.keys(request).every((field) => field === "thinking");
	return {
		...(request.preset === undefined ? named : withoutAgent),
		...(levelOnly && typeof model === "string" ? { model: modelSelection(model).model } : {}),
		...request,
	};
}

/** What an agent Session takes and returns, as data. */
export type AgentInput = string | Message | AgentPrompt;
export type AgentSession = Session<AgentInput, TurnResult>;

/** Starts or opens an agent Session by name, with data only. Recorded code is refused; `{ harness }` opens it. */
export interface AgentOpen {
	/**
	 * The agent's name, as the side serving this client resolves it. Without it the side serving
	 * chooses: a host starts the preset's root role, else its own start role, and reopens an
	 * existing `id` as its log records it.
	 */
	readonly agent?: string;
	/** The preset a new Session starts under; a host reads it, and a server without presets refuses it. */
	readonly preset?: string;
	readonly id?: string;
	/** A child start, under this parent. A reopen naming another parent than the recorded is refused. */
	readonly parent?: string;
	/** The model for this Session, replacing the agent's until a switch replaces it; recorded with its start. */
	readonly model?: string;
	readonly with?: Json;
	/** The harness's typed start argument, as data, checked against its schema at creation. */
	readonly start?: Json;
	/**
	 * Where a new Session's files are: the main checkout it records and its tools run in. A host
	 * resolves its workspace on that target, its own machine when it names none. Without a checkout
	 * a root uses the host's default and a child its parent's. A reopen keeps the one recorded, and
	 * a side serving no host refuses it.
	 */
	readonly checkout?: NamedCheckout;
}
/** Starts or opens a Session of recorded code by name; `send` its input to run it. An agent harness is refused: `{ agent }` opens it. */
export interface HarnessOpen {
	readonly harness: string;
	readonly id?: string;
	/** As `AgentOpen`'s `parent`. */
	readonly parent?: string;
	readonly with?: Json;
	/** As `AgentOpen`'s `checkout`. */
	readonly checkout?: NamedCheckout;
}

/**
 * The agent entry of a steer a boundary joined, recorded where it joined in inbox order beside the
 * deliveries it joined with, so a reader places it there; `inbox.consume` still says it was taken.
 */
export const AGENT_STEER = "steer";

/** The version of `SteerRecord` a `steer` entry records; a reader reads no other. */
export const STEER_VERSION = 1;

/** What a `steer` entry records, at `STEER_VERSION`: the inbox item and the message it joined as. */
export interface SteerRecord {
	readonly v: typeof STEER_VERSION;
	readonly item: string;
	/** The message the model reads, as the agent Session's message schema reads it. */
	readonly message: Json;
}

/** A `steer` entry's record; undefined for data that is not one of `STEER_VERSION`. */
export function steerOf(data: Json | undefined): SteerRecord | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const { v, item, message } = data as JsonObject;
	if (v !== STEER_VERSION || typeof item !== "string" || message === undefined) return undefined;
	return { v, item, message };
}

/**
 * The agent entry of a delivery: a released Call's late result, or a report, as the agent Session
 * read it. It is its own kind, never a user message; only the history the Session builds for the
 * model turns it into a user-role message. A boundary records each under
 * `boundary/<step>/joined/<i>`, in inbox order with its steers (`AGENT_STEER`), and a linked turn
 * its opening under `input`.
 */
export const AGENT_DELIVERY = "delivery";

/** The version of `DeliveryRecord` a `delivery` entry records; a reader reads no other. */
export const DELIVERY_VERSION = 1;

/** What a `delivery` entry records, at `DELIVERY_VERSION`. */
export interface DeliveryRecord {
	readonly v: typeof DELIVERY_VERSION;
	/** The inbox item that delivered it. */
	readonly item: string;
	/** The Call whose outcome it is, as `calls({ id })` takes it. */
	readonly record: string;
	/** That Call's kind: a released tool Call, a report, or any Call handed off to the Session. */
	readonly of: CallKind;
	/** The run that Call was made in, where a reader shows the delivery when no release links it. */
	readonly run?: string;
	/** The call and tool it names to the model; `tool` is empty for a Call that is no tool's. */
	readonly call: string;
	readonly tool: string;
	/** A report member's label, as the report's tool names it, when the result shows one member. */
	readonly member?: string;
	/**
	 * Who a report is from and how its members ended, as its host names them
	 * (`late check · worker`, `2 completed, 1 lost`): display data, never read by the model.
	 */
	readonly from?: string;
	readonly outcome?: string;
	/** The call ended with no result: its process died before it settled. */
	readonly unknown?: true;
	/** What the model reads of the result, through the Session's model boundary. */
	readonly text: string;
	/** The id of the user-role message the model reads it as, minted once when it was recorded. */
	readonly message: string;
}

/** A `delivery` entry's record; undefined for data that is not one of `DELIVERY_VERSION`. */
export function deliveryOf(data: Json | undefined): DeliveryRecord | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	// A delivery written before `from` named its one member by `memberTitle`: who it is from.
	const { memberTitle, ...fields } = data as JsonObject;
	const delivery =
		fields.from === undefined && memberTitle !== undefined
			? { ...fields, from: memberTitle }
			: fields;
	const { v, item, record, of, run, call, tool, member, from, outcome, unknown, text, message } =
		delivery;
	if (v !== DELIVERY_VERSION || !isCallKind(of)) return undefined;
	const strings = [item, record, call, tool, text, message];
	if (!strings.every((field) => typeof field === "string")) return undefined;
	if (unknown !== undefined && unknown !== true) return undefined;
	const optional = [run, member, from, outcome];
	if (!optional.every((field) => field === undefined || typeof field === "string"))
		return undefined;
	return delivery as unknown as DeliveryRecord;
}

/**
 * A notice a host or a Session records in a turn for its reader: something about how the turn runs
 * that the reader should see beside it, such as a role running without a model or tool it names, or
 * a reply requested again after an interruption. Its data is `{ v, text }`, the sentence a reader
 * shows as it is.
 */
export const NOTICE_OWNER = "host";
export const NOTICE_KIND = "notice";

/** The version of a notice's data; a reader leaves out any other. */
export const NOTICE_VERSION = 1;

export interface NoticeRecord {
	readonly v: typeof NOTICE_VERSION;
	readonly text: string;
}

/** A notice entry's data, or none when it is not one this reader reads. */
export function noticeOf(data: Json | undefined): NoticeRecord | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const { v, text } = data as JsonObject;
	return v === NOTICE_VERSION && typeof text === "string" ? { v, text } : undefined;
}
