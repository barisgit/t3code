import {
	declaration,
	type Json,
	type Schema,
	type ToolOffer,
	type ToolResultMedia,
} from "@repo/data";
import type { Repeatability, repeatability } from "../effect";
import type { CallStatus } from "./calls";

// What a tool Call's body is lent by declaring it: the recorded surface of the Call, from whoever
// records it (the kernel), with the option shapes it shares with recorded code, and the masking of
// secrets, from a host. Data and interfaces only, so a tool imports them without either.

/** A tool a tool's body may call: its offer, and the shape of its value when it states one. */
export interface CallableTool extends ToolOffer {
	readonly outputSchema?: Schema<unknown>;
}

/**
 * A recorded Call, awaited for its value. An `unknown` outcome (the effect may have happened) is
 * settled by the code's `onUnknown`, by `session.resolve(call, value)` from outside, or by
 * `recover("cancel")`; it is never rerun.
 */
export interface Call<T> extends PromiseLike<T> {
	readonly id: string;
	readonly key: string;
	status(): Promise<CallStatus>;
	/**
	 * Ends a Call that has not completed; awaiting it then throws `CallError` (`aborted`). An
	 * outcome recorded before the cancel wins, and the Call keeps it.
	 */
	cancel(reason: string): Promise<void>;
}

/** A callback whose value is JSON and may repeat: it needs no schema. */
export interface JsonCallbackOptions {
	readonly effect?: typeof repeatability.pure | typeof repeatability.idempotent;
}

/** A callback that stores its value with a schema; an `external` one may give `onUnknown`. */
export interface SchemaCallbackOptions<T> {
	readonly schema: Schema<T>;
	readonly effect?: Repeatability;
	onUnknown?(): T | Promise<T>;
}

export interface WaitOptions<T> {
	readonly schema: Schema<T>;
	readonly title?: string;
	readonly expiresAt?: string;
	/**
	 * Stored with the wait and shown, frozen, by `waits()` and wait events; the kernel never reads
	 * it and bounds its size no more than the log bounds an entry.
	 */
	readonly meta?: Json;
}

/** What a tool Call made with {@link ToolCalls.tool} gives the body that made it. */
export interface NestedToolResult {
	readonly value: Json;
	/** What the tool shows a model, whole: neither cut nor masked. */
	readonly text: string;
	readonly media?: readonly ToolResultMedia[];
	/** Media the tool made that could not be kept. */
	readonly omittedMedia?: number;
}

/** A nested tool Call with an outcome: its key, and when the log took the outcome. */
export interface SettledCall {
	readonly key: string;
	readonly at: string;
}

/**
 * What a tool that declares {@link calls} receives as `ctx.calls`: its own tool Call's recorded
 * surface. Every key is explicit and scoped under the tool Call, in a segment of the body's own
 * (`<tool Call key>/lent/<key>`), so a model that repeats a call id in a later round gets Calls of
 * its own. The `lent` segment is reserved for the tool's body: a wrap keys its own Calls on
 * `calls.toolKey` outside it and must not key under it. Methods refuse until the body enters, so a
 * supplier can narrow the surface but cannot record under its keys before entry. Each Call is made
 * inside the tool Call, wherever the object is called from: cancelling the tool Call cancels it,
 * and a tool Call whose Calls all wait is waiting. Once the body or its wrap chain has returned or thrown,
 * or the tool Call was cancelled or stopped, every method refuses and writes nothing; release
 * alone ends neither the body nor its object.
 *
 * A body rerun after a crash finds its recorded Calls by key: a callback returns its value, a wait its
 * answer, a child its output, and an append is skipped. Whether the body is rerun at all is its
 * tool's declared effect: `repeatability.idempotent` (or `pure`) reruns it; a tool that declares none is
 * `external`, and an interrupted Call of it is `unknown` and never re-entered. An effect of its own
 * goes in a `callback` with `repeatability.external`, never rerun.
 *
 * A released body's waits and children outlive its run: they stay answerable after the run ends,
 * in later turns and, for a body that may rerun, after a restart; its outcome arrives as the tool
 * Call's late result.
 */
export interface ToolCalls {
	/** The Session's id. */
	readonly id: string;
	/** The tool Call's own id, as `calls({ id })` takes it and a report's `on` names it. */
	readonly call: string;
	/** The tool Call whose body made this one; absent for a call a model or a run made. */
	readonly in?: string;
	/** The inbox item whose run made the tool Call. */
	readonly item: { readonly id: string; readonly key: string };
	/** Aborts when the tool Call is cancelled or its run stops; a release does not abort it. */
	readonly signal: AbortSignal;
	callback<T extends Json>(
		key: string,
		run: () => T | Promise<T>,
		options?: JsonCallbackOptions,
	): Call<T>;
	callback<T>(key: string, run: () => T | Promise<T>, options: SchemaCallbackOptions<T>): Call<T>;
	/** Something outside completes it, validated against its schema, stored as JSON Schema. */
	wait<T extends Json>(key: string, options: WaitOptions<T>): Call<T>;
	/**
	 * The tools {@link tool} calls: those of the run that made this tool Call, the ones its model is
	 * not shown included. Declarations only.
	 */
	tools(): readonly CallableTool[];
	/**
	 * Calls the tool named `name` with `input`, as a tool Call made in this one: through the
	 * Session's wraps, with a record, an output and an approval of its own. It has no release
	 * deadline; the tool Call that waits for it has. A failed one throws `CallError` with the tool's
	 * failure and value, and one whose process stopped before it answered, and that may not run
	 * again, throws it with the kind `unknown_outcome`, again on every rerun. A name that `tools`
	 * does not list throws before anything is recorded.
	 */
	tool(key: string, name: string, input: Json): Call<NestedToolResult>;
	/**
	 * The nested tool Calls that have an outcome, in the order the log took them. A body whose path
	 * depends on which of its Calls ended first takes them in this order, so a rerun, which finds
	 * them all ended, takes the same path.
	 */
	settled(): Promise<readonly SettledCall[]>;
	/**
	 * The keys of the Calls the body made that have no outcome and are still its own, waits aside.
	 * They are handed to the Session when the tool Call ends normally; one that fails hands off none,
	 * and they run on with nobody to take their ends.
	 */
	pending(): readonly string[];
	/**
	 * Hands the Calls made under `keys` to the Session, in the order given: each goes on whatever
	 * becomes of this tool Call, a cancel of it aside, and the Session's model gets its end as a late
	 * result. One that has ended is given at once. Awaiting a Call handed off fails with the kind
	 * `handed-off`. Rejects, handing off none, for a key no Call was made under and for a wait, whose
	 * answer only the code that asked takes. Until this resolves, a crash or a failure of the body
	 * may leave a Call nobody awaits with nobody to take its end.
	 */
	handOff(keys: readonly string[]): Promise<void>;
	/**
	 * One application entry, keyed `app/<tool Call key>/lent/<key>`: a key already recorded is
	 * skipped, so a rerun appends nothing twice. The kernel's owner or kinds reject with `TypeError`.
	 */
	append(
		key: string,
		entry: { readonly owner: string; readonly kind: string; readonly data: Json },
	): Promise<void>;
	/**
	 * A child Session running the harness named `harness`, as the Session's kernel resolves names
	 * (`createKernel({ harnesses })`). The name is recorded with the child, so it must stay
	 * resolvable for as long as the child may be reopened. An unresolved name throws before
	 * anything is recorded, and so does a child started by a released body after its run ended,
	 * since the child would answer a run that takes nothing. `inside`: the tool Call is not
	 * released while the child runs, so the model waits for its answer.
	 */
	session(
		key: string,
		harness: string,
		input: Json,
		options?: { readonly inside?: boolean },
	): Call<Json>;
	/**
	 * Opens the report keyed `key`: a fact on the Call `on` (this tool Call, a Call it made, or one
	 * of its `links`), carrying `data`, which the Session is given once as `on`'s late result,
	 * `{ v: 1, report, members, lost?, data? }`. With no `links` it is given at once, in the append
	 * that opens it. Otherwise it links `links`, the Call ids (`<call>/lent/<key>`) of Calls this
	 * tool Call will make, before any of them is made, and is given in the append recording its
	 * last link's outcome; a link whose outcome is lost (`unknown`, or never made) is listed in
	 * `lost` and the rest are given, while a report whose link a strong stop killed is cancelled
	 * with nothing given. Resolves to the report's Call id. A rerun with the same `on` and `data`
	 * opens and links nothing again and gets that id. Rejects with `ReportRefusal`, linking none,
	 * when a link is no Call this tool Call will make, already reports elsewhere or was made; when
	 * `key` holds another Call or a report on another `on` or with other `data`; when a report
	 * would link a report or be linked by one; and when the report has an outcome or was opened
	 * before this Session was forked.
	 */
	report(
		key: string,
		options: { readonly on: string; readonly links?: readonly string[]; readonly data?: Json },
	): Promise<string>;
	/**
	 * Links `links`, Call ids of Calls this tool Call will make, to `report`, an open report this
	 * Session opened, before any of them is made, so it is given only once they too have outcomes.
	 * Rejects with `ReportRefusal`, linking none, as `report` does.
	 */
	link(report: string, links: readonly string[]): Promise<void>;
}

/**
 * Declares that a tool's body receives its tool Call's {@link ToolCalls} as `ctx.calls`. A
 * requirement: a tool listing it is unready until something supplies it. A kernel's recording
 * lends it to the tools it runs (`ctx.tool`, a recorded agent's tools made ready with the kernel's
 * `lendCalls`); without a kernel, a program supplies it itself with `supply(calls, …)`.
 */
export const calls = declaration<"session.calls", { readonly calls: ToolCalls }>(
	"session.calls",
	null,
	{ requirement: true },
);

/**
 * Registered secret values as a tool's body sees them: by the masks that hide them, never as a
 * list. A text without `maskPrefix` holds no mask. Masking is not a security boundary.
 */
export interface ToolSecrets {
	readonly maskPrefix: string;
	/** Puts a mask's value back where `content` holds that value; any other mask stays as it is. */
	restore(text: string, content: string): string;
	mask(text: string): string;
	/** Every mask in `text`, in order, also one that names no value now; no other text counts. */
	masks(text: string): readonly string[];
	/** Whether `text` holds a line of a value of several lines, which `mask` alone does not find. */
	hasMultilineSecretFragment(text: string): boolean;
}

/**
 * Declares that a tool's body receives {@link ToolSecrets} as `ctx.secrets`. A requirement: a tool
 * listing it is unready until something supplies it. A host supplies it from the registry its
 * program gave; without a host, a program supplies it itself with `supply(secretsToken, …)`.
 */
export const secretsToken = declaration<"tools.secrets", { readonly secrets: ToolSecrets }>(
	"tools.secrets",
	null,
	{ requirement: true },
);
