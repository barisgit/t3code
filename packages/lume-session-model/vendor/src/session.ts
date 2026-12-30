import {
	dataSchema,
	type Failure,
	type Json,
	type JsonSchema,
	type LoopEvent,
	type Schema,
} from "@repo/data";
import type { FoldPage, Snapshot } from "@repo/fold";
import type { RunningSelection } from "./agent";
import type {
	CallKind,
	CallOutputEvent,
	CallRecord,
	CallsQuery,
	CancelCallOutcome,
	ClosedWait,
	CompleteOutcome,
	ResolveOutcome,
	WaitInfo,
} from "./calls/calls";
import type { InboxItem, Receipt, RequestedCompaction, SendOptions } from "./inbox";

/**
 * `waiting`: every Call the run left unfinished awaits an answer from outside (a wait, a clock, a
 * child, an `unknown` Call's resolution) or was released, and at least one awaits; it holds no
 * run, also after a crash. `held`: the run was interrupted while running, or blocked by a Call that
 * differed from the one recorded under its key (`call.changed`), and waits for `recover`.
 * `queued`: a run waits for a free slot.
 */
export type SessionStatus = keyof typeof sessionStatuses;
/** Every status, the table a reader checks a status from outside against. */
export const sessionStatuses = Object.freeze({
	idle: true,
	running: true,
	queued: true,
	waiting: true,
	held: true,
} as const);

/** The limiting resource reported by the kernel holding a capacity-queued run. */
export type WaitingForSlot = "running" | "lineage" | "reserve";

/**
 * Why a held run could not be admitted to replay. `state-unavailable` means a pinned State is
 * unavailable; `harness-changed` means a harness version the opening one does not replay ran it,
 * so it can only be cancelled. Reasons are only added. Clients must handle unknown reason strings.
 */
export type RecoverHoldReason = "state-unavailable" | "harness-changed" | (string & {});

/** Admission only: a resumed run can still hold again during replay. */
export type RecoverOutcome =
	| { readonly status: "resumed" }
	| { readonly status: "re-held"; readonly reason: RecoverHoldReason }
	| { readonly status: "cancelled" }
	| { readonly status: "no-run" };

export interface SessionInfo {
	readonly id: string;
	/** The harness that created the Session, at the version that created it. */
	readonly harness: { readonly name: string; readonly version: number };
	readonly status: SessionStatus;
	/** Only while the holding kernel knows this run is waiting for capacity. */
	readonly waitingFor?: WaitingForSlot;
	/** On a held Session's handle or reader, whether owned durable work advanced after its latest
	 * resume. Absent before the first resume and from catalog rows. */
	readonly heldProgress?: boolean;
	/** On a held Session's handle, or a reader in the kernel holding it, why it is held, when that
	 * is known. Absent from catalog rows. */
	readonly heldReason?: RecoverHoldReason;
	/** Idle, with pending items no run takes before a new input, or the answer to a wait opened outside a run since the stop that holds them back; from a handle or a reader only. */
	readonly heldBack?: true;
	readonly parent?: string;
	readonly meta?: Json;
	/** The Session at the top of its tree: its own id for one with no parent. */
	readonly root: string;
	/** The fixed parent chain, root first and excluding this Session. A fork starts a new chain. */
	readonly ancestors: readonly string[];
	/**
	 * The opaque strings its kernel indexes it by, fixed when it was created, in the order given;
	 * absent for a Session created without any.
	 */
	readonly keys?: readonly string[];
	/**
	 * The record key of its parent's `session` Call that made it, for a Session its parent's Call
	 * made; absent for any other Session.
	 */
	readonly birth?: string;
	/** The latest effective title written by this Session; absent until titled. */
	readonly title?: string;
	/** The Session is a fork: its history starts from another Session's. */
	readonly forked?: true;
	/**
	 * The Session durably accepted an input (`inbox.input`, queued or steered) of its own; absent
	 * before. A list never gives a Session with no parent that is no fork until it is touched: only
	 * its id reaches it.
	 */
	readonly touched?: true;
	readonly children: number;
	readonly lastSeq: number;
	readonly updatedAt: string;
	/**
	 * In a page of the `recent` order or a change-feed item, where the row stands in recent order
	 * (`recentPosition`): opaque to a reader, compared only with positions from the same backend.
	 * A lease or index change keeps the last log write's position. Absent from other reads.
	 */
	readonly position?: string;
	/** Inbox items no run has consumed or withdrawn. */
	readonly pending: number;
	/** The clock of the wait a waiting run awaits first. */
	readonly wakeAt?: string;
	/**
	 * The row is behind its log: an append or delivery the store's index does not hold yet, so its
	 * status, pending items and wake time may lag. Absent once the index holds the log.
	 */
	readonly behind?: true;
}

/**
 * A child Session as the `child` event gives it: what its create fixed, which no later entry
 * changes, so the event is the same in every process and for every kernel's options. Its current
 * row (status, children, last seq, pending items) is `list`'s, `info()`'s or `changes`'s.
 */
export type ChildInfo = Pick<SessionInfo, "id" | "harness" | "parent" | "root" | "meta">;

/**
 * One durable record. `v` is the entry format, written with it. `owner` separates the kernel's
 * kinds, which any reader may decode, from the kinds a harness adds under its own owner. The
 * kernel's kinds, their keys and data are listed in one place: the kernel's implementation
 * doctrine (`openspec/specs/kernel/implementation.md`, "Entry envelope" and the key table).
 */
export interface Entry {
	readonly seq: number;
	/**
	 * The envelope version, 1 unless the kind says otherwise: a `call.done` that names its Call (the
	 * kernel's `CallDone`) is 2, and 3 once it may name its tool Call's `call.body` in place of its
	 * value (`CALL_DONE_VERSION`); a `call.model` is 2 once it may refer to its Call's value in place
	 * of its text, and 3 once it may name a field of that value (`CALL_MODEL_VERSION`); a
	 * `call.intent` is 2 once it records `reportsTo` and 3 once a tool Call names its `tool.schema`
	 * entry (`CALL_INTENT_VERSION`); a `call.cancelled` an interrupted turn's end records for a Call
	 * the turn held is 2, with `foregroundOnly: true`.
	 */
	readonly v: 1 | 2 | 3;
	readonly owner: string;
	readonly kind: string;
	readonly at: string;
	readonly key?: string;
	readonly data: Json;
	/**
	 * The store's random mark of the append that wrote the entry, shared by that append's entries:
	 * a log cut and grown again outside its store holds other nonces at the same seqs, whatever
	 * the entries say. Absent from entries a store wrote without one.
	 */
	readonly nonce?: string;
}

// The kernel's entries a contract may fold, as data: owner, kind and the schema of their data.
// They live in this leaf, beside the `Entry` envelope, so an extension author names them without
// the kernel; the kernel writes them and owns their meaning.

/** The owner of the kernel's entries. */
export const KERNEL_OWNER = "kernel";

/**
 * The envelope version of a `call.done` entry: at 3 its data is a `CallDone`, which as stored may
 * name the seq of its tool Call's `call.body` (`body`) in place of a value equal to it, and every
 * read of the kernel gives with the value; at 2 it is a `CallDone` holding its value; at 1 (written
 * before) it is the Call's value alone, so a rule on a `CallDone` field matches none.
 */
export const CALL_DONE_VERSION = 3;

/**
 * The envelope version of a `call.model` entry: at 3 its data, as stored, holds exactly one of its
 * `text`, `sameAsValue: true` (the text is its Call's string value) and `textAt: "<field>"` (the
 * text is that top-level string field of its Call's value), and every read of the kernel gives it
 * with the text; at 2 it holds its text or `sameAsValue`; at 1 (written before, with no explicit
 * version) it holds its text.
 */
export const CALL_MODEL_VERSION = 3;

/**
 * The envelope version of a `call.intent` entry: at 3 a tool Call's `schema` is the key of the
 * `tool.schema` entry holding its tool's output schema, recorded once per Session for each schema
 * the tool declares, where at 2 it held the schema itself; from 2 its data records `reportsTo`; at
 * 1 (written before) a reader takes it from `in`, else the Call's run.
 */
export const CALL_INTENT_VERSION = 3;

/**
 * A settled Call's record: its kind, its name (the key its code gave the Call builder, under the
 * run's item, such as `model/0/0`, or a position such as `call/3` for a Call made without one) and
 * its value.
 */
export interface CallDone {
	readonly kind: CallKind;
	readonly call: string;
	readonly value: Json;
}

/** A run's output envelope, as its `output` entry records it. */
export type RunOutput = { readonly value: Json } | { readonly failure: Failure };

/** A kernel entry kind as a State rule names it: owner, kind and the schema of its data. */
export interface KernelEntry<K extends string, T> {
	readonly owner: typeof KERNEL_OWNER;
	readonly name: K;
	readonly data: Schema<T>;
}

const itemId = { type: "string" } as const;

/**
 * The kernel's entries a contract may fold: a settled Call, a run's start and its resumes, the run
 * waiting and going on after it waited (each with its item id as data), the run's output
 * envelope and a Session title.
 */
export const kernelEntries = Object.freeze({
	"call.done": kernelEntry<"call.done", CallDone>("call.done", {
		type: "object",
		properties: {
			kind: { enum: ["session", "tool", "callback", "wait"] },
			call: { type: "string" },
			value: {},
		},
		required: ["kind", "call", "value"],
	}),
	"run.start": kernelEntry<"run.start", string>("run.start", itemId),
	"run.resume": kernelEntry<"run.resume", string>("run.resume", itemId),
	"run.waiting": kernelEntry<"run.waiting", string>("run.waiting", itemId),
	"run.running": kernelEntry<"run.running", string>("run.running", itemId),
	title: kernelEntry<"title", { readonly title: string; readonly ifUnnamed?: boolean }>("title", {
		type: "object",
		properties: { title: { type: "string" }, ifUnnamed: { type: "boolean" } },
		required: ["title"],
	}),
	output: kernelEntry<"output", RunOutput>("output", {
		oneOf: [
			{ type: "object", required: ["value"], not: { required: ["failure"] } },
			{
				type: "object",
				properties: {
					failure: { type: "object", required: ["kind", "message", "retryable"] },
				},
				required: ["failure"],
				not: { required: ["value"] },
			},
		],
	}),
});

function kernelEntry<K extends string, T>(name: K, schema: JsonSchema): KernelEntry<K, T> {
	return Object.freeze({ owner: KERNEL_OWNER, name, data: dataSchema<T>(schema) });
}

/**
 * A loop event as a run publishes it. A `text` or `reasoning` batch names `call`, the key under its
 * item of the Call that owns its stream, as the slots of that stream's `partial` entries do
 * (`<call>/<stream>`); `streamedText` shows no batch without one. Reasoning is live only: no
 * entry records it before its Step.
 */
export type PublishedLoopEvent =
	| Exclude<LoopEvent, { readonly type: "text" | "reasoning" }>
	| (Extract<LoopEvent, { readonly type: "text" | "reasoning" }> & { readonly call?: string });

/**
 * What a reader of a Session sees. `seq` is the log's sequence: the entry an event comes from, or
 * for a live event the log's length when it was sent. Several events can share a `seq` (an entry,
 * then the inbox, Call, wait or child events derived from it), so a recorded event also carries a
 * `cursor`: an opaque position, unique in its Session, whose string order is the stream's order,
 * derived from the log alone so every process gives the same cursor to the same event. Resume with
 * `events({ after: cursor })`. Live events record nothing and carry no cursor: a run's published
 * loop events, `call-output`, `status` and `caught-up`.
 *
 * A `wait` event opens a wait and one `wait-closed` event closes it, derived from the entry that
 * closed it, so the waits a reader folds from the events are the waits `waits()` lists after the
 * same entry. A Session's deletion closes every wait it had: its streams reject with
 * `SessionDeletedError` and give nothing after it.
 */
export type SessionEvent =
	| ({ readonly seq: number; readonly cursor: string } & (
			| {
					readonly type: "entry";
					readonly entry: Entry;
					/**
					 * The item of the run the entry belongs to, so a reader never parses a key or a
					 * record's data for it: the run that keyed it (a kernel record or an append), or
					 * the run a keyless `run.resume`, `run.harness`, `run.waiting`, `run.running`,
					 * `run.yield`, `run.queued`, `run.held` or `partial` names. Absent for any other
					 * entry.
					 */
					readonly run?: string;
			  }
			| { readonly type: "inbox"; readonly item: InboxItem }
			| { readonly type: "call"; readonly call: CallRecord }
			| { readonly type: "wait"; readonly wait: WaitInfo }
			| { readonly type: "child"; readonly child: ChildInfo }
			| { readonly type: "wait-closed"; readonly waits: readonly ClosedWait[] }
	  ))
	| ({
			readonly seq: number;
	  } /** The loop's own events, read directly (`event.type === "text"`), tagged with the inbox item. */ & (
			| (PublishedLoopEvent & { readonly item: string })
			| CallOutputEvent
			| {
					readonly type: "status";
					readonly status: SessionStatus;
					readonly waitingFor?: WaitingForSlot;
			  }
			/**
			 * Everything recorded up to `seq` has been replayed; what follows is live. `head` is the
			 * cursor of the last recorded event of the log at that point (absent for an empty log): a
			 * reader that filtered events out resumes after it without reading them again.
			 */
			| {
					readonly type: "caught-up";
					readonly head?: string;
					/** A replay checkpoint before a terminal lag error, not readiness to follow live. */
					readonly lagged?: true;
					/** Current status when following and status is requested; subsequent statuses follow it. */
					readonly current?: {
						readonly status: SessionStatus;
						readonly waitingFor?: WaitingForSlot;
					};
			  }
	  ));

/** A `SessionEvent`'s `type`. */
export type SessionEventType = SessionEvent["type"];

/** Every event type, the table a reader checks `EventsOptions.types` against. */
export const sessionEventTypes = Object.freeze({
	entry: true,
	inbox: true,
	call: true,
	wait: true,
	child: true,
	"wait-closed": true,
	"call-output": true,
	text: true,
	reasoning: true,
	step: true,
	"tool-start": true,
	"tool-end": true,
	round: true,
	boundary: true,
	steered: true,
	continued: true,
	retry: true,
	fallback: true,
	status: true,
	"caught-up": true,
} as const satisfies { readonly [T in SessionEventType]: true });

/**
 * What a Session's `events` takes. `after` is the cursor the stream resumes after, or `"head"` to
 * replay nothing and follow from the log's last event when the stream opens, whose cursor
 * `caught-up` names. `types` keeps only events of those types, filtered at the source: a served
 * client is never sent the rest, and a cursor from any stream resumes any other. `caught-up` is the
 * stream's framing, not content: it is given whatever `types` says. `live: false` ends the stream
 * after `caught-up` instead of following; omitted, it follows.
 */
export interface EventsOptions {
	readonly after?: string;
	readonly types?: readonly SessionEventType[];
	readonly live?: boolean;
	readonly signal?: AbortSignal;
}

/**
 * What `Session.watch` takes: a fold its host serves, named and versioned as the fold's snapshots
 * are, and the Session cursor the reader's own state is at, if any.
 */
export interface WatchOptions {
	readonly fold: string;
	readonly version: number;
	readonly after?: string;
	readonly signal?: AbortSignal;
}

/**
 * An item of `Session.watch`: the served fold's snapshot, at most once and only first, which stands
 * for every event up to its `after` and replaces whatever state the reader had; then the Session's
 * events after that cursor.
 */
export type WatchItem = { readonly snapshot: Snapshot } | { readonly event: SessionEvent };

/** Where to fork a Session and, in the kernel, the new Session's own metadata and keys. */
export interface ForkOptions {
	readonly atSeq?: number;
	readonly id?: string;
	readonly meta?: Json;
	/** The fork's keys (`OpenOptions.keys`), none unless given: a fork takes none of its source's. */
	readonly keys?: readonly string[];
}

/**
 * What `Session.page` takes: a served fold, as `WatchOptions` names it, the unit to read before (a
 * snapshot's or a page's `earlier`), and about how many bytes to give, at most the host's window.
 */
export interface PageOptions {
	readonly fold: string;
	readonly version: number;
	readonly before: string;
	readonly bytes?: number;
}

/** What `Session.compact` is asked: a Session-unique `key`, a `focus` to keep in view, and why. */
export interface CompactOptions {
	readonly key?: string;
	readonly focus?: string;
	readonly reason?: RequestedCompaction;
}

export type CompactResult =
	| { readonly status: "compacted"; readonly tokensBefore: number; readonly tokensAfter: number }
	| { readonly status: "nothing-to-compact" | "unsupported" };

/**
 * An input the Session refused outright: nothing was delivered, so a sender may keep it and offer
 * it again. `accepted()` and `result()` reject with it, in process and, as a `RemoteError` of the
 * same `code`, over the wire. A `TypeError` so that callers that catch one keep catching it.
 */
export class InputRefused extends TypeError {
	readonly code = "refused";

	constructor(message: string) {
		super(message);
		this.name = "InputRefused";
	}
}

/**
 * A request the Session accepted whose run is held: it continues once `recover` resumes the run,
 * so asking again without its `key` would do the work twice. Over the wire, the `held` code.
 */
export class RunHeld extends Error {
	readonly code = "held";

	constructor(message: string) {
		super(message);
		this.name = "RunHeld";
	}
}

/** What `send` returns at once. Nothing is lost when a method is never called. */
export interface Submission<O> {
	readonly key: string;
	accepted(): Promise<Receipt>;
	/** The result of the run this item opened or joined; a wait the run opens arrives first as a `wait` event of `events()`. */
	result(): Promise<O>;
	/**
	 * The events of that run, from its start; finite. Leaving, `signal` or `LaggedError`
	 * stops reading only. The result is still available; use `Session.events` to resume the log.
	 */
	events(options?: { readonly signal?: AbortSignal }): AsyncIterable<SessionEvent>;
	withdraw(): Promise<"withdrawn" | "already-consumed">;
	/** Interrupts only the active run this item opened or joined, with the same scope as `Session.abort()`. */
	abort(): Promise<void>;
}

/** How a handle is closed. */
export interface CloseOptions {
	/**
	 * Stops the Session's work once no handle a host gave out stays attached, as a user leaving
	 * it unattended asks: a running run is held for `recover`, a waiting one stays waiting, and
	 * the lease is given back now rather than at the retention deadline. An open of the Session
	 * before the last handle closes cancels it. Needs the scope `abort` needs. A kernel's own
	 * handles do not act on it.
	 */
	readonly stop?: boolean;
}

/**
 * One Session, generic in what its harness takes and returns.
 *
 * Who owns execution. A run belongs to the kernel that holds the Session's lease, not to any
 * handle. `kernel.open`, `host.sessions.open` and `get`, a `Client` and an extension's
 * `ctx.client` each return a handle: a view that reads, sends and completes. Closing a handle ends
 * its open streams; a run, Call, wait or admission it started goes on. Once the last handle of a
 * Session is closed and it is at rest, its kernel lets it go: its lease is given back until the
 * next open. A run ends by itself, by `abort()`, or is held for `recover` when its kernel closes
 * (`kernel.close()`, which `host.close()` calls).
 */
export interface Session<I = Json, O = Json> {
	readonly id: string;
	info(): Promise<SessionInfo>;
	/** Admission completes whether or not this handle stays open. */
	send(input: I, options?: SendOptions): Submission<O>;
	/** The item sent with this key, observed again (after a reconnect or a restart). */
	submission(key: string): Submission<O>;
	inbox(): Promise<readonly InboxItem[]>;
	waits(): Promise<readonly WaitInfo[]>;
	complete(wait: string, value: Json): Promise<CompleteOutcome>;
	children(): Promise<readonly SessionInfo[]>;
	/** Rejects with a `RangeError` for an `after` or `limit` that is not a whole number of 0 or more. */
	history(range?: { readonly after?: number; readonly limit?: number }): Promise<readonly Entry[]>;
	/**
	 * Replays the recorded events after the cursor `after` (from the start without one), then
	 * follows live, until `signal` aborts or the loop breaks; either stops reading only. With
	 * `types` only events of those types are given, and with `live: false` the stream ends at
	 * `caught-up` (`EventsOptions`). A cursor this Session cannot have given, an unknown type or
	 * an option it does not have throws `TypeError`. If the reader lags, the stream rejects with
	 * `LaggedError`; reopen after the last recorded cursor or caught-up head you consumed.
	 * Live-only events have no replay.
	 */
	events(options?: EventsOptions): AsyncIterable<SessionEvent>;
	/**
	 * The fold `fold` at `version` as the Session's host keeps it: without `after`, its snapshot
	 * first, then the events after the snapshot's `after`; with `after`, the events after it. Either
	 * way the events are those `events({ after, types })` gives for the fold's types, live. A fold
	 * the host does not serve at that version rejects with `UnservedFoldError` before any item; a
	 * kernel's own handle serves none. `LaggedError` ends only this read; resume with `after`.
	 */
	watch(options: WatchOptions): AsyncIterable<WatchItem>;
	/**
	 * The units of the served fold `fold` strictly before `before`, oldest first, from its state as
	 * the host keeps it, caught up to the Session's head: what a window left out, read back towards
	 * the Session's start through each page's `earlier`. Refuses as `watch` does, and with
	 * `UnknownUnitError` for a unit the state does not hold.
	 */
	page(options: PageOptions): Promise<FoldPage>;
	/**
	 * What the Session runs from its next turn, as its host resolved it; `undefined` while nothing
	 * is resolved. A kernel's own handle resolves nothing.
	 */
	running(): Promise<RunningSelection | undefined>;
	/**
	 * The Calls of this Session matching `query`, newest first; `unknown` ones wait for `resolve`
	 * or `recover`. With `id` it gives that Call alone, or none.
	 */
	calls(query?: CallsQuery): Promise<readonly CallRecord[]>;
	/**
	 * Supplies the outcome of a Call whose effect may have happened (`unknown`). The value is
	 * validated against the result schema stored with the Call's intent (`invalid-value`); a Call
	 * that stored none (a tool without `outputSchema`) is `no-schema` and is settled by
	 * `recover("cancel")`. A resolved value is recorded as the Call's result before the code sees it.
	 */
	resolve(call: string, value: Json): Promise<ResolveOutcome>;
	/** Cancels a recorded Call and its descendants, including released work; settled outcomes win. */
	cancelCall(callId: string, reason: string): Promise<CancelCallOutcome>;
	/**
	 * Stops the Session and every agent it owns: its open Calls are cancelled (their owned
	 * children stopped, no report of them given), the late results of its work it has not accepted
	 * are withdrawn and its run ends with `reason`, so nothing of the stop wakes it. What agents
	 * that already answered left running stops too, where this process holds them. It resolves once
	 * the stop is carried out; input sent later starts a run as usual, which also takes what a
	 * person answered before the stop; so does a run that a later answer starts.
	 */
	stop(reason: string): Promise<void>;
	/**
	 * Resume admits a held run after its resume mark is written; a refusal can leave it held.
	 * Cancel dismisses a held run and can also dismiss a waiting one. `no-run` means this call
	 * found no held run to admit or dismiss and did not dismiss a waiting run. It does not mean
	 * the Session is idle. A store failure rejects. A held child is recovered on its own Session; a
	 * host Session's `recover` also takes the decision for the held children its open Calls wait on.
	 */
	recover(action: "resume" | "cancel"): Promise<RecoverOutcome>;
	/**
	 * Writes a context edit through the harness's compaction; the original entries stay. It is an
	 * inbox item run in its turn, after a run in progress, and settles with the compaction's result.
	 * A `key` is unique in the Session like a send's: a repeat, also after a restart, returns that
	 * compaction's result, also when it gave another `focus`, which the harness's compaction is
	 * asked to keep in view. A harness without a compaction answers `unsupported`. While the Session's
	 * run is held it rejects at once naming that run, since only `recover` ends it: with `InputRefused` when nothing was delivered, with `RunHeld` when the compaction was.
	 */
	compact(options?: CompactOptions): Promise<CompactResult>;
	fork(options?: ForkOptions): Promise<Session<I, O>>;
	/**
	 * Interrupts the active run and its foreground Calls, one that only waits after a reopen too.
	 * Released work and inbox items stay. A held run is `recover`'s to decide.
	 */
	abort(): Promise<void>;
	/**
	 * Releases this handle: its streams end. No run, Call, wait or admission is affected; the last
	 * handle's close lets the kernel give the Session's lease back once it is at rest. With
	 * `stop`, see `CloseOptions`.
	 */
	close(options?: CloseOptions): Promise<void>;
}
