import { CounterTallies, canFold, FoldedSlices } from "./aggregation";

/** Structural metadata only. Strings must be identities or declared names, never content. */
const argumentFields = {
	extensionId: "string",
	surfaceKey: "string",
	nodeCount: "number",
	invalidations: "number",
	cpuUserMs: "number",
	cpuSystemMs: "number",
	rssBytes: "number",
	heapUsedBytes: "number",
	heapTotalBytes: "number",
	externalBytes: "number",
	sessionId: "string",
	turnId: "string",
	stepId: "string",
	stepIndex: "number",
	toolCallId: "string",
	toolName: "string",
	role: "string",
	kind: "string",
	count: "number",
	bytes: "number",
	durationMs: "number",
} as const;

/** Structural fields and their types share one runtime allowlist. */
export type TraceArgs = {
	readonly [Key in keyof typeof argumentFields]?: (typeof argumentFields)[Key] extends "number"
		? number
		: string;
};

/** Counter series are finite numbers; attribution belongs in the track id, never args. */
export type TraceCounterArgs = {
	readonly [Key in keyof TraceArgs]?: NonNullable<TraceArgs[Key]> extends number
		? TraceArgs[Key]
		: never;
};

/** Content-free identities distinguishing counter tracks within a process. */
export type TraceCounterIdentity = Pick<TraceArgs, "sessionId" | "kind">;

/** Chrome Trace Event envelope, using epoch microseconds for cross-process merging. */
export interface TraceEvent {
	readonly name: string;
	readonly cat: string;
	readonly ph: "b" | "e" | "i" | "C" | "M" | "X";
	readonly ts: number;
	readonly pid: number;
	readonly tid: number;
	readonly id?: string;
	readonly id2?: { readonly local: number };
	readonly dur?: number;
	readonly s?: "t";
	readonly args?:
		| TraceArgs
		| { readonly name: string }
		| { readonly openSpans: string }
		| { readonly count: number; readonly profilePath: string };
}

/** An envelope before the recorder adds its process, thread and, when omitted, timestamp. */
export type PendingTraceEvent = Omit<TraceEvent, "pid" | "tid" | "ts"> & {
	ts?: number;
	tid?: number;
};

/** Recording policy a host chooses; the default writes every slice. */
export interface TraceRecorderOptions {
	/**
	 * Complete slices shorter than this many microseconds that run inside another slice are not
	 * written. They are summed per name and attribution into one `<cat>.folded` instant (`count`,
	 * `durationMs`) when the outermost slice ends, or at `flush()`. 0 writes every slice.
	 */
	readonly foldBelowMicros?: number;
}

/** Idempotently closable work; async spans overlap independently, synchronous slices nest. */
export interface TraceSpan {
	/** Idempotent; close in finally, including failed and aborted work. */
	end(): void;
}

/** Structural attribution retained for stall sampling, never an operation's payload. */
export interface OpenTraceSpan {
	readonly id: number;
	readonly name: string;
	readonly cat: string;
	readonly args: TraceArgs;
}

/** Span identities one stall-sampling interval retains besides the open ones. */
const MAX_INTERVAL_SPANS = 1024;

/** Drop undeclared keys even when callers bypass TypeScript's excess-property check. */
function safeArgs(args: TraceArgs): TraceArgs {
	if (args === emptyArgs) return emptyArgs;
	const result: Record<string, string | number> = {};
	for (const key in args) {
		if (!isArgumentKey(key)) continue;
		const value = args[key];
		if (
			typeof value === argumentFields[key] &&
			(typeof value !== "number" || Number.isFinite(value))
		)
			if (typeof value === "string" || typeof value === "number") result[key] = value;
	}
	return result;
}

/** Check keys before reading untyped values, including prototype-like property names. */
function isArgumentKey(key: string): key is keyof typeof argumentFields {
	return Object.hasOwn(argumentFields, key);
}

const noopSpan: TraceSpan = Object.freeze({ end() {} });
const emptyArgs: TraceArgs = Object.freeze({});
interface Installation {
	readonly recorder: TraceRecorder;
	readonly previous: Installation | undefined;
	removed: boolean;
}
let active: Installation | undefined;

/** Guard enabled before constructing args or observer closures. */
export const tracing = {
	get enabled(): boolean {
		return active !== undefined;
	},
	span(name: string, cat: string, args: TraceArgs = emptyArgs): TraceSpan {
		return active?.recorder.span(name, cat, args) ?? noopSpan;
	},
	/** Synchronous-only work: complete slices nest on the thread track; close before yielding. */
	syncSpan(name: string, cat: string, args: TraceArgs = emptyArgs): TraceSpan {
		return active?.recorder.syncSpan(name, cat, args) ?? noopSpan;
	},
	/**
	 * Record an already completed interval, in performance.now() milliseconds, after installation.
	 * `args` takes the same declared, content-free metadata as spans.
	 */
	measure(
		name: string,
		cat: string,
		start: number,
		end: number,
		args: TraceArgs = emptyArgs,
	): void {
		if (active === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end < start)
			return;
		active.recorder.write({
			name,
			cat,
			ph: "X",
			ts: traceMicros(start),
			dur: traceMicros(end) - traceMicros(start),
			...(args === emptyArgs ? {} : { args: safeArgs(args) }),
		});
	},
	instant(name: string, cat: string, args: TraceArgs = emptyArgs): void {
		active?.recorder.event(name, cat, "i", args);
	},
	counter(
		name: string,
		cat: string,
		args: TraceCounterArgs,
		identity?: TraceCounterIdentity,
	): void {
		active?.recorder.counter(name, cat, args, identity);
	},
	/**
	 * Add to numeric series that are written as one counter sample per track at each recorder
	 * `flush()`, for high-rate events whose rate matters and whose individual samples do not.
	 */
	tally(name: string, cat: string, args: TraceCounterArgs, identity?: TraceCounterIdentity): void {
		active?.recorder.tally(name, cat, args, identity);
	},
};

/** Install at composition; removing an older owner never disrupts a newer installation. */
export function installTracer(recorder: TraceRecorder): () => void {
	const installation: Installation = { recorder, previous: active, removed: false };
	active = installation;
	return () => {
		installation.removed = true;
		while (active?.removed) active = active.previous;
	};
}

/** Async ids separate overlapping work; synchronous complete slices preserve thread nesting. */
export class TraceRecorder {
	readonly #write: (event: TraceEvent) => void;
	readonly #pid: number;
	readonly #foldBelowMicros: number;
	readonly #folded = new FoldedSlices();
	readonly #tallies = new CounterTallies();
	#syncDepth = 0;
	readonly #writePending = (event: PendingTraceEvent): void => this.write(event);
	readonly #open = new Map<number, OpenTraceSpan>();
	#sequence = 0;
	// Ring of the current interval's spans: filling it is a store, so a tick without a stall
	// allocates nothing.
	readonly #interval: (OpenTraceSpan | undefined)[] = new Array<OpenTraceSpan | undefined>(
		MAX_INTERVAL_SPANS,
	);
	#intervalCount = 0;
	#intervalFloor = 0;
	// Spans open when the interval began and closed in it. Kept outside the ring so a burst of
	// short spans cannot overwrite them; bounded by the spans that were open at the start.
	readonly #carried: OpenTraceSpan[] = [];

	constructor(write: (event: TraceEvent) => void, pid: number, options: TraceRecorderOptions = {}) {
		this.#write = write;
		this.#pid = pid;
		this.#foldBelowMicros = options.foldBelowMicros ?? 0;
	}

	/** Snapshot of unfinished spans; reading it does not consume interval activity. */
	get openSpans(): readonly OpenTraceSpan[] {
		return [...this.#open.values()];
	}

	/**
	 * Start a sampling interval. Spans that closed earlier stop being attributable; spans still
	 * open stay so, and ones open now that close later are retained when they do.
	 */
	beginInterval(): void {
		this.#interval.fill(undefined, 0, Math.min(this.#intervalCount, MAX_INTERVAL_SPANS));
		this.#intervalCount = 0;
		this.#carried.length = 0;
		this.#intervalFloor = this.#sequence;
	}

	/**
	 * Spans that ran during the interval: started in it, open when it began or open now, including
	 * work closed before a delayed sample. Retains the newest 1024 per interval; older closed
	 * activity is omitted under load. Callers list only when they report: it allocates.
	 */
	intervalSpans(): readonly OpenTraceSpan[] {
		const count = Math.min(this.#intervalCount, MAX_INTERVAL_SPANS);
		const oldest = this.#intervalCount - count;
		const spans = new Map<number, OpenTraceSpan>();
		for (let at = 0; at < count; at++) {
			const span = this.#interval[(oldest + at) % MAX_INTERVAL_SPANS];
			if (span !== undefined) spans.set(span.id, span);
		}
		for (const span of this.#carried) spans.set(span.id, span);
		for (const [id, span] of this.#open) spans.set(id, span);
		return [...spans.values()];
	}

	/** Start an independent async span, filtering undeclared metadata keys at the boundary. */
	span(name: string, cat: string, args: TraceArgs): TraceSpan {
		const id = ++this.#sequence;
		const metadata = safeArgs(args);
		const open = { id, name, cat, args: metadata };
		this.#track(open);
		this.write({ name, cat, ph: "b", id2: { local: id }, args: metadata });
		return {
			end: () => {
				if (!this.#open.delete(id)) return;
				this.#retainClosed(open);
				this.write({ name, cat, ph: "e", id2: { local: id } });
			},
		};
	}

	/** Preserve structural open-work attribution while emitting one complete synchronous slice. */
	syncSpan(name: string, cat: string, args: TraceArgs): TraceSpan {
		const start = traceNow();
		const id = ++this.#sequence;
		const metadata = safeArgs(args);
		const open = { id, name, cat, args: metadata };
		this.#track(open);
		this.#syncDepth++;
		return {
			end: () => {
				if (!this.#open.delete(id)) return;
				this.#syncDepth--;
				this.#retainClosed(open);
				const micros = traceNow() - start;
				if (micros < this.#foldBelowMicros && this.#syncDepth > 0 && canFold(metadata))
					this.#folded.add(open, start, micros);
				else this.write({ name, cat, ph: "X", ts: start, dur: micros, args: metadata });
				if (this.#syncDepth === 0) this.#folded.drain(this.#writePending);
			},
		};
	}

	/** Record a thread-scoped instant with the same metadata boundary as spans. */
	event(name: string, cat: string, ph: "i", args: TraceArgs): void {
		this.write({ name, cat, ph, args: safeArgs(args), s: "t" });
	}

	/** Numeric args form series; a stable tuple id preserves kind/Session track attribution. */
	counter(
		name: string,
		cat: string,
		args: TraceCounterArgs,
		identity?: TraceCounterIdentity,
	): void {
		this.write({
			name,
			cat,
			ph: "C",
			args: numericSeries(args),
			...(identity === undefined ? {} : { id: counterId(identity) }),
		});
	}

	/** Numeric series are summed until `flush()`; see `tracing.tally`. */
	tally(name: string, cat: string, args: TraceCounterArgs, identity?: TraceCounterIdentity): void {
		this.#tallies.add(
			name,
			cat,
			identity === undefined ? undefined : counterId(identity),
			numericSeries(args),
		);
	}

	/** Write what folding and tallying have summed; hosts call it on a timer and before closing. */
	flush(): void {
		this.#folded.drain(this.#writePending);
		this.#tallies.drain(this.#writePending);
	}

	/** Adapter-only metadata and stall slices; application sites use bounded ambient args. */
	write(event: PendingTraceEvent): void {
		try {
			this.#write({ pid: this.#pid, tid: 0, ts: event.ts ?? traceNow(), ...event });
		} catch {
			/* Observation cannot change the originating operation's outcome. */
		}
	}

	#track(open: OpenTraceSpan): void {
		this.#open.set(open.id, open);
		this.#remember(open);
	}

	/** A span that began in an earlier interval and closes in this one is not remembered yet. */
	#retainClosed(span: OpenTraceSpan): void {
		if (span.id <= this.#intervalFloor) this.#carried.push(span);
	}

	#remember(span: OpenTraceSpan): void {
		this.#interval[this.#intervalCount++ % MAX_INTERVAL_SPANS] = span;
	}
}

/** Declared numeric series only: strings, undeclared keys and nonfinite values are dropped. */
function numericSeries(args: TraceCounterArgs): Record<string, number> {
	const values: Record<string, number> = {};
	for (const key in args) {
		if (!isArgumentKey(key) || argumentFields[key] !== "number") continue;
		const value = args[key];
		if (typeof value === "number" && Number.isFinite(value)) values[key] = value;
	}
	return values;
}

/** The track id: the JSON tuple of Session and kind, null for what is absent or not a string. */
function counterId(identity: TraceCounterIdentity): string {
	return JSON.stringify([
		typeof identity.sessionId === "string" ? identity.sessionId : null,
		typeof identity.kind === "string" ? identity.kind : null,
	]);
}

/** Shared epoch clock in microseconds. */
export function traceNow(): number {
	return traceMicros(performance.now());
}

/**
 * Epoch microseconds of a performance.now() reading. The origin and the reading are rounded
 * separately: their sum is near 1.8e12 ms, where a double resolves only about 0.24 us, so rounding
 * the sum shifts each timestamp by a fraction that depends on the process's origin and makes a
 * difference of two timestamps off by one microsecond. Every endpoint shares one rounded origin,
 * so a duration depends only on its own readings and a child slice never ends after its parent.
 */
function traceMicros(now: number): number {
	return Math.round(performance.timeOrigin * 1000) + Math.round(now * 1000);
}
