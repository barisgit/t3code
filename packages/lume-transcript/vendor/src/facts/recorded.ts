import type { Cost, Json, JsonObject, Usage } from "@repo/data";
import { isFinal } from "@repo/fold";
import {
	AGENT_CONTEXT_EDIT,
	AGENT_DELIVERY,
	AGENT_OWNER,
	AGENT_SWITCH,
	type CallRecord,
	type CompactResult,
	deliveryOf,
	type Entry,
	isExtensionModelCall,
	NOTICE_KIND,
	NOTICE_OWNER,
	noticeOf,
	recordedSelection,
	type Selection,
	switched,
	switchRefusal,
	switchRequest,
} from "@repo/session-model";
import { boundText } from "../bound";
import { heldRun } from "../held";
import { callMachine } from "../machines";
import { addRecord } from "../parts";
import { stepResponse } from "../response";
import type { RecordPart, TranscriptState } from "../state";
import { changed } from "../turns";
import type { ContextUse, DeliveryPart, ModelUse, RecordedUsage } from "../view-types";
import { compactedAt, measuredBy } from "./measured";

// What an agent Session's runs spent and chose beside their parts: the usage and cost of each
// recorded model Step, summed per run and for the Session as running sums, so a step costs the
// same however long the Session; the switches its prompts recorded; and its compactions.

/**
 * A callback Call's final record contributes its ordered response and independently recorded invocation facts.
 * Private extension work contributes only spend. Each Call recorded open contributes once. A compaction plan or harness value without Step meta
 * reports no spend, and absent token fields never become zero. Session sums count even a run the
 * window left out; that run's own sums are a miss.
 */
export function recordedModelStep(
	state: TranscriptState,
	record: CallRecord,
	seq: number,
): boolean {
	if (!isFinal(callMachine, record.status)) {
		state.steps.add(record.key);
		return false;
	}
	if (!state.steps.delete(record.key)) return false;
	const conversation = !isExtensionModelCall(record.local);
	const response = conversation && stepResponse(state, record, seq);
	const step = recordedMeta(record.value);
	if (step === undefined) return response;
	const { model, answered } = step;
	if (conversation) {
		if (model !== undefined) state.model = model;
		// Context is the last answered invocation, never the spend of an unsuccessful retry.
		if (answered) {
			delete state.context;
			if (model !== undefined && step.usage?.inputTokens !== undefined)
				state.context = { model: model.model, inputTokens: step.usage.inputTokens };
			measuredBy(state, step.usage);
		}
	}
	addSpend(state, step);
	const spend = step.usage !== undefined || step.cost !== undefined || step.unpriced;
	if (spend) {
		const run = heldRun(state, record.run);
		if (run !== undefined) {
			addSpend(run, step);
			changed(state, run);
		}
	}
	return spend || (conversation && (model !== undefined || answered || response));
}

/**
 * An entry an agent Session wrote: a switch records what the next turn runs and, as a context
 * edit and a delivery do, stands in its run's parts where it was recorded. The delivery a linked
 * run opened with is its first part, so its text counts in the run's bytes as every part's does.
 */
export function agentEntry(
	state: TranscriptState,
	entry: Entry,
	item: string | undefined,
	seq: number,
): boolean {
	if (entry.owner === "host" && entry.kind === "selection-intent") {
		const { v, ...fields } = objectOf(entry.data) ?? {};
		if (
			v !== 1 ||
			!Object.keys(fields).length ||
			Object.entries(fields).some(
				([key, value]) =>
					!["agent", "preset", "model", "thinking"].includes(key) || typeof value !== "string",
			)
		)
			return false;
		state.selection = fields;
		delete state.selected;
		return true;
	}
	if (entry.owner !== AGENT_OWNER) return false;
	const id = entry.key ?? String(seq);
	const data = objectOf(entry.data);
	if (entry.kind === AGENT_SWITCH && data !== undefined) {
		const selected = readSelection(data);
		if (selected !== undefined) {
			state.selected = selected;
			// What the next turn runs is the model in effect until a step records what it ran.
			state.model = modelUse(selected);
		}
		// A switch that only records a selection (at creation, or a reopen's) requested nothing.
		const request = switchRequest(data);
		if (request === undefined) return selected !== undefined;
		const refused = switchRefusal(data);
		if (refused !== undefined) {
			addPart(state, item, seq, { kind: "switch", id, fields: request, refused });
			return true;
		}
		state.selection = switched(state.selection ?? {}, request);
		addPart(state, item, seq, { kind: "switch", id, fields: request });
		return true;
	}
	if (entry.kind === AGENT_DELIVERY) {
		const part = deliveryPart(entry.data);
		return part !== undefined && addPart(state, item, seq, part);
	}
	if (entry.kind !== AGENT_CONTEXT_EDIT) return false;
	const name = typeof data?.name === "string" ? data.name : undefined;
	const after = compactedContext(state, data);
	if (after !== undefined) state.context = after;
	compactedAt(state, item, id);
	const added = addPart(state, item, seq, {
		kind: "compaction",
		id,
		...(name === undefined ? {} : { name }),
		...(data === undefined ? {} : { edit: data }),
	});
	return added || after !== undefined;
}

/**
 * What a compaction leaves in the context: the tokens the edit estimated for what the next step
 * sends, for the model in effect, until a step answers with the measured input.
 */
function compactedContext(
	state: TranscriptState,
	data: JsonObject | undefined,
): ContextUse | undefined {
	const model = state.model?.model ?? state.context?.model;
	if (model === undefined || !isCount(data?.tokensAfter)) return undefined;
	return { model, inputTokens: data.tokensAfter };
}

/** A notice the host recorded stands in its run's parts where it was recorded. */
export function noticeEntry(
	state: TranscriptState,
	entry: Entry,
	item: string | undefined,
	seq: number,
): boolean {
	if (entry.owner !== NOTICE_OWNER || entry.kind !== NOTICE_KIND) return false;
	const notice = noticeOf(entry.data);
	if (notice === undefined) return false;
	return addPart(state, item, seq, {
		kind: "notice",
		id: entry.key ?? String(seq),
		text: notice.text,
	});
}

/** The part a delivery entry stands in its run as, or none when its data is not a delivery. */
function deliveryPart(data: Entry["data"]): DeliveryPart | undefined {
	const delivery = deliveryOf(data);
	if (delivery === undefined) return undefined;
	const { call, tool, record, of, member, from, outcome, unknown, text } = delivery;
	return {
		kind: "delivery",
		id: delivery.item,
		call,
		tool,
		record,
		of,
		...(member === undefined ? {} : { member }),
		...(from === undefined ? {} : { from }),
		...(outcome === undefined ? {} : { outcome }),
		...(unknown === undefined ? {} : { unknown }),
		...boundText(text),
	};
}

function modelUse({ model, thinking }: Selection): ModelUse {
	return thinking === undefined ? { model } : { model, thinking };
}

/**
 * The selection a switch recorded as `resolved`, or none: a record of another version leaves the
 * one in force, so a damaged entry costs a reader a stale selection, never the whole view.
 */
function readSelection(data: JsonObject): Selection | undefined {
	try {
		return recordedSelection(data);
	} catch {
		return undefined;
	}
}

/** The compact request's recorded outcome; counts are copied, never recomputed from an edit. */
export function compactResult(envelope: Json): CompactResult | undefined {
	const value = objectOf(objectOf(envelope)?.value);
	if (value?.status === "nothing-to-compact" || value?.status === "unsupported")
		return { status: value.status };
	if (value?.status === "compacted" && isCount(value.tokensBefore) && isCount(value.tokensAfter))
		return {
			status: "compacted",
			tokensBefore: value.tokensBefore,
			tokensAfter: value.tokensAfter,
		};
	return undefined;
}

/** Adds a part the entry creates to its run: a miss when the state does not hold the run. */
function addPart(state: TranscriptState, item: string | undefined, seq: number, part: RecordPart) {
	const run = heldRun(state, item);
	if (run?.turn === undefined) return false;
	addRecord(run, { seq, part });
	changed(state, run);
	return true;
}

interface RecordedMeta {
	readonly model?: ModelUse;
	readonly usage?: RecordedUsage;
	readonly cost?: Cost;
	/** It recorded usage without a price, or a cost it says is unknown. */
	readonly unpriced: boolean;
	readonly answered: boolean;
}

/**
 * The meta of a recorded Step (`{ step, stream? }`, `step.meta` a `StepMeta`), read by shape as
 * the streamed-text reader reads its text, and whether the step answered.
 */
function recordedMeta(value: Json | undefined): RecordedMeta | undefined {
	const step = objectOf(objectOf(value)?.step);
	const meta = objectOf(step?.meta);
	if (meta === undefined) return undefined;
	const model =
		typeof meta.model === "string"
			? {
					model: meta.model,
					...(typeof meta.thinking === "string" ? { thinking: meta.thinking } : {}),
				}
			: undefined;
	const usage = recordedUsage(objectOf(meta.usage));
	const price = objectOf(meta.cost);
	const cost =
		isCount(price?.usd) && typeof price?.complete === "boolean"
			? { usd: price.usd, complete: price.complete }
			: undefined;
	return {
		...(model === undefined ? {} : { model }),
		...(usage === undefined ? {} : { usage }),
		...(cost === undefined ? {} : { cost }),
		unpriced: cost === undefined && (usage !== undefined || price?.complete === false),
		answered: step?.stop !== "error" && step?.stop !== "aborted",
	};
}

function isCount(value: Json | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const TOKEN_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"reasoningTokens",
] as const satisfies readonly (keyof Usage)[];

function recordedUsage(value: JsonObject | undefined): RecordedUsage | undefined {
	const fields = TOKEN_FIELDS.flatMap((key) => (isCount(value?.[key]) ? [[key, value[key]]] : []));
	return fields.length === 0 ? undefined : Object.fromEntries(fields);
}

function sum(before: RecordedUsage | undefined, usage: RecordedUsage): RecordedUsage {
	return Object.fromEntries(
		TOKEN_FIELDS.flatMap((key) => {
			const a = before?.[key];
			const b = usage[key];
			return a === undefined && b === undefined ? [] : [[key, (a ?? 0) + (b ?? 0)]];
		}),
	);
}

/**
 * Cost stays absent until a price is in, so `unpriced` holds what came before it: a call may record
 * an unknown cost and no usage to infer it from. Once there is a cost, `complete` retains it.
 */
function addSpend(
	holder: Pick<TranscriptState, "usage" | "cost" | "unpriced">,
	{ usage, cost, unpriced }: Pick<RecordedMeta, "usage" | "cost" | "unpriced">,
): void {
	if (usage !== undefined) holder.usage = sum(holder.usage, usage);
	if (unpriced) holder.unpriced = true;
	if (cost === undefined && holder.cost === undefined) return;
	holder.cost = {
		usd: (holder.cost?.usd ?? 0) + (cost?.usd ?? 0),
		complete:
			(holder.cost?.complete ?? true) && (cost?.complete ?? true) && holder.unpriced !== true,
	};
}

function objectOf(value: Json | undefined): JsonObject | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as JsonObject)
		: undefined;
}
