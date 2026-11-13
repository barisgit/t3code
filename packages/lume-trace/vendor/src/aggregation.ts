import type { OpenTraceSpan, PendingTraceEvent, TraceArgs } from "./index";

interface FoldedSlice {
	readonly cat: string;
	readonly args: TraceArgs;
	readonly ts: number;
	count: number;
	totalMicros: number;
}

/** The folded instant owns `count` and `durationMs`; a slice using them keeps its own record. */
export function canFold(args: TraceArgs): boolean {
	return !("count" in args) && !("durationMs" in args);
}

/**
 * Complete slices too short to read individually, summed per name, category and attribution.
 * Counts and totals survive; only each slice's own timestamp and duration are given up.
 */
export class FoldedSlices {
	readonly #byName = new Map<string, FoldedSlice[]>();

	add(slice: OpenTraceSpan, ts: number, micros: number): void {
		const group = this.#byName.get(slice.name) ?? [];
		this.#byName.set(slice.name, group);
		let folded = group.find(
			(candidate) => candidate.cat === slice.cat && sameArgs(candidate.args, slice.args),
		);
		if (folded === undefined) {
			folded = { cat: slice.cat, args: slice.args, ts, count: 0, totalMicros: 0 };
			group.push(folded);
		}
		folded.count++;
		folded.totalMicros += micros;
	}

	/**
	 * One `<cat>.folded` instant per group of several slices, at the first of them; a group of one
	 * is written as the slice it was, since an instant would be no smaller. Empties the groups.
	 */
	drain(write: (event: PendingTraceEvent) => void): void {
		for (const [name, group] of this.#byName)
			for (const folded of group)
				write(
					folded.count === 1
						? {
								name,
								cat: folded.cat,
								ph: "X",
								ts: folded.ts,
								dur: folded.totalMicros,
								args: folded.args,
							}
						: {
								name,
								cat: `${folded.cat}.folded`,
								ph: "i",
								s: "t",
								ts: folded.ts,
								args: {
									...folded.args,
									count: folded.count,
									durationMs: folded.totalMicros / 1000,
								},
							},
				);
		this.#byName.clear();
	}
}

/** Numeric series summed per counter track until drained: rates without a sample per event. */
export class CounterTallies {
	readonly #tracks = new Map<
		string,
		{
			readonly name: string;
			readonly cat: string;
			readonly id: string | undefined;
			readonly sums: Record<string, number>;
		}
	>();

	add(
		name: string,
		cat: string,
		id: string | undefined,
		values: Readonly<Record<string, number>>,
	): void {
		const key = `${name}\0${id}`;
		let track = this.#tracks.get(key);
		if (track === undefined) {
			track = { name, cat, id, sums: {} };
			this.#tracks.set(key, track);
		}
		for (const series in values)
			track.sums[series] = (track.sums[series] ?? 0) + (values[series] ?? 0);
	}

	/** One counter sample per track; empties the tracks. */
	drain(write: (event: PendingTraceEvent) => void): void {
		for (const { name, cat, id, sums } of this.#tracks.values())
			write({ name, cat, ph: "C", args: sums, ...(id === undefined ? {} : { id }) });
		this.#tracks.clear();
	}
}

function sameArgs(a: TraceArgs, b: TraceArgs): boolean {
	let keys = 0;
	for (const key in a) {
		keys++;
		if (a[key as keyof TraceArgs] !== b[key as keyof TraceArgs]) return false;
	}
	for (const _ in b) keys--;
	return keys === 0;
}
