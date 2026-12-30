import type { Failure, Json, JsonSchema, ToolResultMedia } from "@repo/data";

/** The namespace of recorded model invocations, including host-internal work. */
export const MODEL_CALL_PREFIX = "model/";

/** The run-relative namespace reserved for model invocations made by extension bodies. */
export const EXTENSION_MODEL_CALL_PREFIX = `${MODEL_CALL_PREFIX}extension/`;

/** Whether a run-relative Call key belongs to a private extension model invocation. */
export function isExtensionModelCall(key: string): boolean {
	return key.startsWith(EXTENSION_MODEL_CALL_PREFIX);
}

/** The run-relative namespace of a turn's compactions: their plans' Calls and recorded edits. */
export const COMPACTION_PREFIX = "compaction/";

/** Whether a run-relative Call key is a model invocation a compaction made, such as its summary. */
export function isCompactionModelCall(key: string): boolean {
	return key.startsWith(`${EXTENSION_MODEL_CALL_PREFIX}${COMPACTION_PREFIX}`);
}

/** The Calls, named by who completes them. */
export const CALL_KINDS = ["session", "tool", "callback", "wait", "report"] as const;
export type CallKind = (typeof CALL_KINDS)[number];

/** Whether `value` names one of the Calls. */
export function isCallKind(value: unknown): value is CallKind {
	return (CALL_KINDS as readonly unknown[]).includes(value);
}
/** Where a Call is in its life; a yielded or detached Call reads `running` or `waiting`. */
export type CallStatus = "running" | "waiting" | "done" | "failed" | "unknown" | "cancelled";

export interface CallRecord {
	/** The Call's id in its Session, which `resolve` and `calls({ id })` take; its key in a kernel's log. */
	readonly id: string;
	readonly kind: CallKind;
	readonly key: string;
	/** The item of the run whose key space holds the Call: `key` is `<run>/<local>`. */
	readonly run: string;
	/** The key the run gave the Call, so a reader never parses `key`. */
	readonly local: string;
	/** The immediate enclosing Call's id; absent for a top-level Call. */
	readonly in?: string;
	/**
	 * Who the Call's end is for: the Call it was made in, else its run's item, or the Session's id
	 * once it was handed off (its maker ended normally while it ran).
	 */
	readonly reportsTo: string;
	/**
	 * Set once the Call was handed off to the Session: its end is the Session's, `reportsTo` its
	 * id. Read this, never `reportsTo` against the Session's id, which a run's item id can equal.
	 */
	readonly handedOff?: true;
	/**
	 * Set once the Call is recorded detached, so nobody waits on it: by its intent, or a later
	 * `call.detached`, which a body's detaching release (a service) records with the release.
	 */
	readonly detached?: true;
	/** Set once the Call yielded: its caller went on, and its end reaches its maker later. */
	readonly yielded?: true;
	readonly status: CallStatus;
	/** A tool Call's tool, by the name its intent recorded. */
	readonly tool?: string;
	/** A `session` Call's child Session. */
	readonly child?: string;
	/** Set for a `session` Call that owns its child: the child answers it at rest. */
	readonly owned?: true;
	/**
	 * Set for a `session` Call whose own birth made `child`: its Session's log records the create
	 * (`call.child`). A claim of an existing Session, a refused birth and a birth a fork inherited
	 * from its source have none.
	 */
	readonly born?: true;
	/** The report Call this Call's outcome reports in, once it is enrolled. */
	readonly report?: string;
	/** The exact subject Call of a `report`, independent of its rendering tool. */
	readonly on?: string;
	readonly input?: Json;
	readonly value?: Json;
	readonly failure?: Failure;
	/** The reason a cancelled Call recorded. */
	readonly reason?: string;
	/** The text the model received for the outcome, recorded with it (`call.model`). */
	readonly text?: string;
	/**
	 * What a tool Call has written of its output while it runs (`RunningOutput`), given by
	 * `calls({ id })` alone and only until the Call's outcome is recorded.
	 */
	readonly output?: RunningOutput;
	/** The media a tool Call's result named, recorded with it (`call.media`); `media.read` reads them. */
	readonly media?: readonly ToolResultMedia[];
	/** The result schema `resolve` validates against: an `external` callback's, a tool's output schema, a wait's. */
	readonly schema?: JsonSchema;
}

/** The most bytes of a running Call's output a record carries: its end. */
export const RUNNING_OUTPUT_BYTES = 64 * 1024;

/**
 * The output a running tool Call has written so far. It only grows, and it is stored apart from
 * the log, so no event carries it: a reader told that it grew (`call-output`) reads it again.
 */
export interface RunningOutput {
	/**
	 * The end of the output: all of it, or of its last `RUNNING_OUTPUT_BYTES` what follows the
	 * first line break, so a cut never shows the end of a line whose start it dropped; without
	 * a line break there, those bytes from the first whole character.
	 */
	readonly text: string;
	/** The UTF-8 bytes of the whole output when `text` was read. */
	readonly bytes: number;
}

/**
 * The output the running tool Call `call` writes grew to `bytes` UTF-8 bytes; `item` is the inbox
 * item of the Call's run, as on a loop event. A live event: it carries none of the output, which
 * `calls({ id: call })` reads (`CallRecord.output`), and a writer sends it once per batch of
 * appends, so a reader that missed some, or attached after them, reads the same output as one
 * that saw each.
 */
export interface CallOutputEvent {
	readonly type: "call-output";
	readonly item: string;
	readonly call: string;
	readonly bytes: number;
}

/**
 * Which Calls `Session.calls` gives: those matching every field given. `id` names one Call, so a
 * reader that holds a Call's id (a transcript's tool part, a wait) reads its whole record, its
 * value and model text included, without listing the Session's Calls.
 */
export interface CallsQuery {
	readonly id?: string;
	readonly status?: CallStatus;
	readonly kind?: CallKind;
	/**
	 * The members of the report Call of this id, in the order they were enrolled, from the one
	 * after the member `after`, at most `limit` of them: a page costs its members, whatever the
	 * report's size.
	 */
	readonly report?: string;
	readonly after?: string;
	readonly limit?: number;
}

export interface WaitInfo {
	/** `<session>#<seq>` ({@link waitId}): the Session's id, then the wait entry's seq, so `complete` needs no Session. */
	readonly id: string;
	/** The key the harness gave `ctx.wait`: how a program finds its wait without matching the title. */
	readonly key: string;
	readonly session: string;
	readonly title?: string;
	/** Stored with the wait; the kernel validates a completion against it with no writer open. */
	readonly schema: JsonSchema;
	readonly since: string;
	readonly expiresAt?: string;
	/** What the wait's maker stored for clients to show; the kernel never reads it. */
	readonly meta?: Json;
	/** In a multi-Session index read, this wait's Session has unprojected writes. */
	readonly behind?: true;
}

/**
 * Whether `wait` has nothing to ask a person: its schema takes one value only, or it waits for an
 * endpoint, and the program that made it answers when what it waits for has happened. A client
 * shows it and offers no form.
 */
export function asksNothing(wait: Pick<WaitInfo, "schema" | "meta">): boolean {
	return "const" in wait.schema || endpointWait(wait) !== undefined;
}

/** The `meta.kind` of a wait for an endpoint. */
export const ENDPOINT_WAIT = "endpoint";

/** What a turn's wait for an endpoint says of it. */
export interface EndpointWait {
	readonly origin: string;
	/** Why the endpoint is not trusted ("its certificate has expired"); absent while it is out of reach. */
	readonly problem?: string | undefined;
	/** How many waits the turn already spent on this outage, no call answered since the first. */
	readonly earlier: number;
}

/** What a turn's wait for an endpoint holds for the program that answers it. */
export function endpointWaitMeta({ origin, problem, earlier }: EndpointWait): Json {
	return { kind: ENDPOINT_WAIT, origin, earlier, ...(problem === undefined ? {} : { problem }) };
}

/**
 * The endpoint `wait` waits for, when a turn waits for one. The program answers it with
 * `complete(wait.id, answer)` once what it says is no longer so: `true` once the endpoint can be
 * reached, `false` when it is out of reach after all, or a string saying why it is not trusted.
 */
export function endpointWait({ meta }: Pick<WaitInfo, "meta">): EndpointWait | undefined {
	if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
	const { kind, origin, problem, earlier } = meta as { readonly [key: string]: Json };
	if (kind !== ENDPOINT_WAIT || typeof origin !== "string") return undefined;
	return {
		origin,
		...(typeof problem === "string" ? { problem } : {}),
		earlier: typeof earlier === "number" ? earlier : 0,
	};
}

/** The origin of the endpoint `wait` waits for (`endpointWait`). */
export function awaitedEndpoint(wait: Pick<WaitInfo, "meta">): string | undefined {
	return endpointWait(wait)?.origin;
}

/** Why a turn waits for an endpoint, as one line. */
export function outageTitle({ origin, problem }: Omit<EndpointWait, "earlier">): string {
	const { host } = new URL(origin);
	return problem === undefined ? `${host} cannot be reached` : `${host} is not trusted: ${problem}`;
}

/** What a person is told when a turn begins to wait for an endpoint, or waits for another reason. */
export function outageText(outage: Omit<EndpointWait, "earlier">): string {
	const over = outage.problem === undefined ? "can" : "is";
	return `${outageTitle(outage)}. The turn goes on by itself once it ${over}.`;
}

/**
 * A Session's outages as a client without a standing status tells them: `begun` gives a sentence
 * once per outage and change of its reason, `resumed` one before the first output after it. An endpoint that answers a probe
 * and drops the request again is one outage, however many waits it takes. Give it every wait the
 * client reads; one closed without an answer, as with a cancelled turn, tells nothing more.
 */
export class OutageNews {
	#outage: { readonly origin: string; text: string; told?: string; over: boolean } | undefined;

	opened(wait: Pick<WaitInfo, "meta">): void {
		const awaited = endpointWait(wait);
		if (awaited === undefined) return;
		const { origin } = awaited;
		const now = { origin, text: outageText(awaited), over: false };
		this.#outage = this.#outage?.origin === origin ? { ...this.#outage, ...now } : now;
	}

	/** A wait `opened` was given is closed; of any other it is not told. */
	closed(reason: WaitClosedReason): void {
		if (reason !== "answered") this.#outage = undefined;
		else if (this.#outage !== undefined) this.#outage.over = true;
	}

	/** The sentence for an outage going on now, unless it was the last one told. */
	begun(): string | undefined {
		const outage = this.#outage;
		if (outage === undefined || outage.told === outage.text || outage.over) return undefined;
		outage.told = outage.text;
		return outage.text;
	}

	/** The turn gives output: the sentence for a told outage that is over. */
	resumed(): string | undefined {
		const outage = this.#outage;
		if (outage === undefined || !outage.over) return undefined;
		this.#outage = undefined;
		if (outage.told === undefined) return undefined;
		return `${new URL(outage.origin).host} can be reached again. The turn goes on.`;
	}
}

/** A read of an index: its value, if any, and whether the index lagged the log when read. */
export interface IndexedRead<T> {
	readonly value: T | undefined;
	readonly behind: boolean;
}

/** A named Session's open waits as the index holds them, even when its index is behind. */
export interface SessionWaits {
	readonly value: readonly WaitInfo[];
	readonly behind: boolean;
}

/**
 * Why a wait closed, so a client folding open waits needs no rule of its own: `answered` by its
 * completion; `expired` at its explicit deadline; `cancelled` or `unknown` with its own outcome or that of the Call it was made in
 * (re-entry records `unknown` for a Call whose outcome it cannot know); `ended` when the code that
 * would take its answer ended and the log records no outcome for the wait. A run's end and a
 * released Call's outcome cancel the waits they leave open, so those close `cancelled`.
 */
export type WaitClosedReason = "answered" | "cancelled" | "unknown" | "ended" | "expired";

/** Every {@link WaitClosedReason}; a reason outside it is not one. */
export const waitClosedReasons: readonly WaitClosedReason[] = Object.freeze([
	"answered",
	"cancelled",
	"unknown",
	"ended",
	"expired",
]);

/** A wait a `wait-closed` event closes: the `id` and `key` its `wait` event gave, and why. */
export interface ClosedWait {
	readonly id: string;
	readonly key: string;
	readonly reason: WaitClosedReason;
}

/** The id of the wait recorded at `seq` in `session`'s log. */
export function waitId(session: string, seq: number): string {
	return `${session}#${seq}`;
}

/**
 * The Session and log position a wait id names, or `undefined` for a string that is not one. The
 * seq is read after the last `#`, so a Session id may itself hold one.
 */
export function parseWaitId(
	id: string,
): { readonly session: string; readonly seq: number } | undefined {
	const mark = id.lastIndexOf("#");
	const digits = id.slice(mark + 1);
	if (mark <= 0 || !/^\d+$/.test(digits)) return undefined;

	const seq = Number(digits);
	return Number.isSafeInteger(seq) ? { session: id.slice(0, mark), seq } : undefined;
}

export type CancelCallOutcome = "cancelled" | "already-settled" | "no-such-call";

export type CompleteOutcome = "completed" | "already-completed" | "invalid-value" | "no-such-wait";

export type ResolveOutcome =
	| "resolved"
	| "invalid-value"
	| "no-schema"
	| "not-unknown"
	| "no-such-call";
