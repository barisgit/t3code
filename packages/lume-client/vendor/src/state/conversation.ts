import {
	type MessageContext,
	type ProtocolMessage,
	type ProtocolValue,
	type SessionEntry,
	type SessionStopCause,
	type ToolActivityFact,
	type ToolOutcomeStatus,
	userText,
} from "@repo/protocol";
import type { SessionViewState } from "./contracts";
import { type JournalTurn, journalTurns } from "./journal-turns";

/**
 * How a turn or a tool call stands, in the TUI's activity vocabulary, so every client draws the
 * same status glyph for it.
 */
export type ConversationState = "working" | "done" | "stopped" | "failed" | "lost";

/** A top-level tool call: settled from its durable result, or running from live activity. */
export interface ConversationTool {
	readonly name: string;
	/**
	 * What the call acted on, from its declared activity facts: a query and its scope, locations or
	 * a label (`TODO in src`, `notes.md`). Absent when the tool declares none.
	 */
	readonly target?: string;
	readonly state: ConversationState;
	/** Observed milliseconds for the call, when the host recorded them. */
	readonly durationMs?: number;
	/** The result as the model received it; absent while the call runs. */
	readonly result?: ProtocolValue;
}

/** Presentation text with stable source identity, not a replacement journal or protocol fold. */
export interface ConversationMessage {
	readonly id: string;
	readonly role: string;
	readonly text: string;
	readonly live: boolean;
	/** The turn the message belongs to; absent on entries written before turn records. */
	readonly turnId?: string;
	/** The durable entry's timestamp; absent on live text. */
	readonly at?: string;
	/** Present on tool rows, whose `text` is the tool name. */
	readonly tool?: ConversationTool;
}

/**
 * A turn's members in order. A finished turn keeps its last assistant message apart as `answer`,
 * so a client can fold the work to one line and leave the answer visible.
 */
export interface ConversationTurn {
	readonly kind: "turn";
	readonly id: string;
	readonly state: ConversationState;
	/** From the turn's start to its end; absent while it runs or without a retained start. */
	readonly durationMs?: number;
	/** Why the turn failed; absent on every other state. */
	readonly error?: string;
	readonly work: readonly ConversationMessage[];
	readonly answer?: ConversationMessage;
}

/** User input and turn-less messages stand alone; everything a turn produced groups under it. */
export type ConversationBlock =
	| { readonly kind: "message"; readonly message: ConversationMessage }
	| ConversationTurn;

const TOOL_STATES: Readonly<Record<ToolOutcomeStatus, ConversationState>> = {
	success: "done",
	error: "failed",
	blocked: "failed",
	unhandled: "failed",
	invalid: "failed",
	aborted: "stopped",
	// Released to the background; `toolState` reads whether the call still runs.
	background: "done",
};

const STOP_STATES: Partial<Record<SessionStopCause, ConversationState>> = {
	completed: "done",
	toolTerminate: "done",
	error: "failed",
	overflow: "failed",
	answerExhausted: "failed",
};

/** Retained messages and current live snapshots; the SDK owns live-to-durable retirement. */
export function conversationMessages(state: SessionViewState): readonly ConversationMessage[] {
	const durable = durableMessages(state);
	return [...durable.messages, ...liveMessages(state, durable)];
}

interface DurableMessages {
	readonly messages: readonly ConversationMessage[];
	/** Replies already retained, whose live text is retired. */
	readonly committed: ReadonlySet<string>;
	/** Calls with a durable result, whose live activity is retired. */
	readonly settledCalls: ReadonlySet<string>;
	/** Turn markers at message boundaries, including turns with no visible output. */
	readonly turns: ReadonlyMap<number, readonly string[]>;
}

function durableMessages(state: SessionViewState): DurableMessages {
	const committed = new Set<string>();
	const settledCalls = new Set<string>();
	// Admission facts belong to the exact reply occurrence, not a reused provider id.
	const admitted = new Map<string, readonly ToolActivityFact[]>();
	const messages: ConversationMessage[] = [];
	const turns = new Map<number, string[]>();
	const seenTurns = new Set<string>();
	for (const { anchor, entry } of state.transcript) {
		const key = JSON.stringify([anchor.sessionId, anchor.entryId]);
		const turn = turnOf(entry);
		recordTurnMarker(entry, turns, seenTurns, messages.length);
		if (entry.kind === "message" && entry.display !== false)
			messages.push({
				id: key,
				role: entry.message.role,
				text: messageText(entry.message, entry.context),
				live: false,
				at: entry.timestamp,
				...turn,
			});
		else if (entry.kind === "reply" || entry.kind === "step") {
			committed.add(entry.id);
			if (entry.kind === "reply")
				for (const call of entry.calls)
					if (call.activity !== undefined)
						admitted.set(callKey(entry.id, call.toolCallId), call.activity);
			entry.responseMessages.forEach((message, index) => {
				const text = messageText(message);
				if (text.length > 0)
					messages.push({
						id: `${key}:${index}`,
						role: message.role,
						text,
						live: false,
						at: entry.timestamp,
						...turn,
					});
			});
		} else if (entry.kind === "result") {
			settledCalls.add(callKey(entry.stepId, entry.content.toolCallId));
			messages.push({
				id: key,
				role: "tool",
				text: entry.content.toolName,
				live: false,
				at: entry.timestamp,
				...turn,
				tool: settledTool(
					state,
					entry,
					entry.toolActivity?.[entry.toolCallId] ??
						admitted.get(callKey(entry.stepId, entry.toolCallId)) ??
						[],
				),
			});
		}
	}
	return { messages, committed, settledCalls, turns };
}

/** Keep empty turns in journal order, even when the retained page starts at their terminal. */
function recordTurnMarker(
	entry: SessionEntry,
	turns: Map<number, string[]>,
	seen: Set<string>,
	position: number,
): void {
	const { turnId } = turnOf(entry);
	if (turnId === undefined || seen.has(turnId) || entry.kind === "message") return;
	seen.add(turnId);
	const markers = turns.get(position) ?? [];
	markers.push(turnId);
	turns.set(position, markers);
}

/** Interleave retained turn identities with their messages before adding provisional live output. */
function* conversationTimeline(state: SessionViewState): Generator<string | ConversationMessage> {
	const durable = durableMessages(state);
	const messages = [...durable.messages, ...liveMessages(state, durable)];
	for (let index = 0; index <= messages.length; index++) {
		yield* durable.turns.get(index) ?? [];
		const message = messages[index];
		if (message !== undefined) yield message;
	}
}

/** Provider call ids repeat; the opening entry (or provisional response) owns settlement. */
function callKey(opening: string | undefined, callId: string): string {
	return JSON.stringify([opening, callId]);
}

function liveMessages(
	state: SessionViewState,
	{ committed, settledCalls }: DurableMessages,
): readonly ConversationMessage[] {
	const messages: ConversationMessage[] = [];
	for (const activity of state.toolActivity) {
		// Nested calls belong to their parent's row; settled ones arrive as durable results.
		if (
			activity.parent !== undefined ||
			settledCalls.has(
				callKey(activity.toolStartedEntryId ?? activity.responseId, activity.toolCallId),
			)
		)
			continue;
		if (activity.status !== "input" && activity.status !== "running") continue;
		messages.push({
			id: JSON.stringify([
				"tool",
				activity.toolStartedEntryId ?? activity.responseId,
				activity.toolCallId,
			]),
			role: "tool",
			text: activity.toolName,
			live: true,
			tool: { name: activity.toolName, ...targetOf(activity.activity), state: "working" },
		});
	}
	for (const text of state.assistantText) {
		if (committed.has(text.responseId)) continue;
		messages.push({
			id: JSON.stringify([text.responseId, text.contentIndex]),
			role: "assistant",
			text: text.textSnapshot,
			live: true,
		});
	}
	return messages;
}

/**
 * Groups `conversationMessages` by turn. Live messages carry no turn identity, so they join the
 * latest unfinished turn, or stand alone when none is retained.
 */
export function conversationBlocks(state: SessionViewState): readonly ConversationBlock[] {
	const ended = new Map(
		journalTurns(state.transcript).flatMap((turn): [string, JournalTurn][] =>
			turn.end.turnId === undefined ? [] : [[turn.end.turnId, turn]],
		),
	);
	const starts = new Map<string, string>();
	for (const { entry } of state.transcript)
		if (entry.kind === "turn_started") starts.set(entry.turnId, entry.timestamp);

	const blocks: (ConversationBlock | { kind: "open"; id: string; work: ConversationMessage[] })[] =
		[];
	const open = new Map<string, ConversationMessage[]>();
	let latestOpen: ConversationMessage[] | undefined;
	for (const message of conversationTimeline(state)) {
		if (typeof message === "string") {
			if (open.has(message)) continue;
			const work: ConversationMessage[] = [];
			open.set(message, work);
			if (!ended.has(message)) latestOpen = work;
			blocks.push({ kind: "open", id: message, work });
			continue;
		}
		const turnId = message.turnId;
		if (message.role === "user" || (turnId === undefined && !message.live)) {
			blocks.push({ kind: "message", message });
			continue;
		}
		// Live messages carry no turn identity yet; they belong to the turn still running.
		const work = turnId === undefined ? latestOpen : open.get(turnId);
		if (work !== undefined) {
			work.push(message);
			continue;
		}
		if (turnId === undefined) {
			blocks.push({ kind: "message", message });
			continue;
		}
		const group = [message];
		open.set(turnId, group);
		if (!ended.has(turnId)) latestOpen = group;
		blocks.push({ kind: "open", id: turnId, work: group });
	}
	return blocks.map((block) =>
		block.kind === "open" ? turnBlock(block.id, block.work, ended.get(block.id), starts) : block,
	);
}

function turnBlock(
	id: string,
	members: readonly ConversationMessage[],
	journal: JournalTurn | undefined,
	starts: ReadonlyMap<string, string>,
): ConversationTurn {
	if (journal === undefined) return { kind: "turn", id, state: "working", work: members };

	const end = journal.end;
	const started = starts.get(id);
	const durationMs =
		started === undefined ? undefined : Date.parse(end.timestamp) - Date.parse(started);
	const answerAt = members.findLastIndex((message) => message.role === "assistant");
	const state =
		end.kind === "turn_ended" ? (STOP_STATES[end.stopCause] ?? "stopped") : ("done" as const);
	return {
		kind: "turn",
		id,
		state,
		...(durationMs === undefined || Number.isNaN(durationMs) ? {} : { durationMs }),
		// A stopped turn records why the model call ended (`aborted`); only a failure has news in it.
		...(state === "failed" && end.kind === "turn_ended" && end.errorMessage !== undefined
			? { error: end.errorMessage }
			: {}),
		work: answerAt < 0 ? members : members.filter((_, index) => index !== answerAt),
		...(answerAt < 0 ? {} : { answer: members[answerAt] }),
	};
}

function turnOf(entry: SessionEntry): { readonly turnId?: string } {
	return "turnId" in entry && typeof entry.turnId === "string" ? { turnId: entry.turnId } : {};
}

function settledTool(
	state: SessionViewState,
	entry: Extract<SessionEntry, { kind: "result" }>,
	facts: readonly ToolActivityFact[],
): ConversationTool {
	const callId = entry.content.toolCallId;
	const durationMs = entry.toolDurations?.durationsMs[callId];
	return {
		name: entry.content.toolName,
		...targetOf(facts),
		state: toolState(state, entry),
		...(durationMs === undefined ? {} : { durationMs }),
		result: entry.content.output,
	};
}

/**
 * Every target the facts name, each once, comma-joined: a query then where it looked (`.`, the
 * workspace itself, goes without saying), else locations, else the label. The TUI's tool headings
 * read the same facts in the same order.
 */
function targetOf(facts: readonly ToolActivityFact[]): { readonly target?: string } {
	const targets = new Set<string>();
	for (const fact of facts) {
		const locations = fact.locations ?? [];
		if (fact.query !== undefined) {
			const scope = locations.filter((location) => location !== ".").join(", ");
			targets.add(scope.length === 0 ? fact.query : `${fact.query} in ${scope}`);
		} else if (locations.length > 0) for (const location of locations) targets.add(location);
		else if (fact.label !== undefined) targets.add(fact.label);
	}
	return targets.size === 0 ? {} : { target: [...targets].join(", ") };
}

/** A released call keeps running until its `call_end`; the live call list says whether it has. */
function toolState(
	state: SessionViewState,
	entry: Extract<SessionEntry, { kind: "result" }>,
): ConversationState {
	if (entry.outcomeUnknown === true) return "lost";
	if (entry.status !== "background") return TOOL_STATES[entry.status];
	const callId = entry.callIds?.[entry.content.toolCallId];
	return state.backgroundCalls.some((call) => call.callId === callId) ? "working" : "done";
}

/**
 * Text remains exact; tool calls are drawn as tool rows, and other non-text parts get an honest
 * portable label instead of disappearing. Host context added to a user message at delivery is not
 * what the user wrote, so its ranges, which index the first part, are left out.
 */
function messageText(message: ProtocolMessage, context?: MessageContext): string {
	if (typeof message.content === "string") return userText(message.content, context);
	return message.content
		.flatMap((part, index) => {
			if (part.type === "text") return [index === 0 ? userText(part.text, context) : part.text];
			if (part.type === "tool_call") return [];
			if (part.type === "tool_result") return [`[${part.toolName} result]`];
			return [`[${part.type}]`];
		})
		.join("\n");
}
