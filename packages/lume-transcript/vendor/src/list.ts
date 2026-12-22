// An immutable list that a change copies only along one path, after Clojure's PersistentVector
// (Bagwell's array mapped trie with a tail): its items sit in leaves of 32 under a tree of nodes
// of 32, and the last leaf is kept apart as the tail. `push` copies the tail, and once in 32 the
// path the full tail joins; `pop` copies the tail, and once in 32 takes the last leaf back out as
// the tail; `with` copies the path to one leaf. A list of a million items is four
// levels deep, so a change costs about the same for a long list as for a short one, and the
// lists before and after it share every leaf it did not touch.

const BITS = 5;
const WIDTH = 1 << BITS;
const MASK = WIDTH - 1;

/** A node: under `shift` 0 a leaf of items, above it a node of nodes. */
type Node = readonly unknown[];

interface Range<T> {
	readonly list: PersistentList<T>;
	readonly start: number;
	readonly end: number;
	readonly offset: number;
}

/** An immutable list of `T`, read like an array: `length`, `at`, and iteration in order. */
export class PersistentList<T> implements Iterable<T> {
	static readonly #empty = new PersistentList<never>(0, BITS, [], []);

	readonly length: number;
	/** How far the root's index digits are shifted: `BITS` for a root of leaves. */
	private readonly shift: number;
	private readonly root: Node;
	/** The last 1 to 32 items, or none in an empty list. */
	private readonly tail: readonly T[];

	private constructor(
		length: number,
		shift: number,
		root: Node,
		tail: readonly T[],
		private readonly ranges?: readonly Range<T>[],
	) {
		this.length = length;
		this.shift = shift;
		this.root = root;
		this.tail = tail;
	}

	static empty<T>(): PersistentList<T> {
		return PersistentList.#empty;
	}

	/** A list of `items` in their order, built at a step per item. */
	static from<T>(items: readonly T[]): PersistentList<T> {
		const length = items.length;
		if (length <= WIDTH) return new PersistentList(length, BITS, [], items.slice());
		const start = tailStart(length);
		let nodes: Node[] = chunks(items.slice(0, start));
		let shift = BITS;
		while (nodes.length > WIDTH) {
			nodes = chunks(nodes);
			shift += BITS;
		}
		return new PersistentList(length, shift, nodes, items.slice(start));
	}

	at(index: number): T | undefined {
		if (this.ranges !== undefined) {
			const range = this.rangeAt(index);
			return range?.list.at(range.start + index - range.offset);
		}
		if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
		const start = tailStart(this.length);
		if (index >= start) return this.tail[index - start];
		return this.leafOf(index)[index & MASK] as T;
	}

	/** The list with `value` at `index`, or this list when `index` is outside it. */
	with(index: number, value: T): PersistentList<T> {
		if (!Number.isInteger(index) || index < 0 || index >= this.length) return this;
		if (this.ranges !== undefined) {
			const range = this.rangeAt(index);
			if (range === undefined) return this;
			return PersistentList.ranged(
				this.ranges.map((r) =>
					r === range ? { ...r, list: r.list.with(r.start + index - r.offset, value) } : r,
				),
			);
		}
		const start = tailStart(this.length);
		if (index >= start) {
			const tail = this.tail.slice();
			tail[index - start] = value;
			return new PersistentList(this.length, this.shift, this.root, tail);
		}
		const root = assoc(this.root, this.shift, index, value);
		return new PersistentList(this.length, this.shift, root, this.tail);
	}

	/** The list with `value` appended. */
	push(value: T): PersistentList<T> {
		if (this.ranges !== undefined) {
			const last = this.ranges.at(-1);
			if (last === undefined) return PersistentList.from([value]);
			const list =
				last.end === last.list.length ? last.list.push(value) : last.list.with(last.end, value);
			return PersistentList.ranged([
				...this.ranges.slice(0, -1),
				{ ...last, list, end: last.end + 1 },
			]);
		}
		const { length, shift, root, tail } = this;
		if (tail.length < WIDTH) return new PersistentList(length + 1, shift, root, [...tail, value]);
		// The full tail joins the tree; the root grows a level once the tree has no room for it.
		if (length >>> BITS > 1 << shift) {
			const grown = [root, path(shift, tail)];
			return new PersistentList(length + 1, shift + BITS, grown, [value]);
		}
		return new PersistentList(length + 1, shift, joined(root, shift, length, tail), [value]);
	}

	/** The list without its last item. */
	pop(): PersistentList<T> {
		if (this.ranges !== undefined) return this.slice(0, Math.max(0, this.length - 1));
		const { length, shift, root, tail } = this;
		if (length <= 1) return PersistentList.empty();
		if (tail.length > 1) return new PersistentList(length - 1, shift, root, tail.slice(0, -1));
		// The tail empties: the tree's last leaf becomes it, and a root left one child loses a level.
		const last = this.leafOf(length - 2) as readonly T[];
		const rest = withoutLast(root, shift, length) ?? [];
		if (shift > BITS && rest.length === 1)
			return new PersistentList(length - 1, shift - BITS, rest[0] as Node, last);
		return new PersistentList(length - 1, shift, rest, last);
	}

	*[Symbol.iterator](): Iterator<T> {
		if (this.ranges !== undefined) {
			for (const range of this.ranges)
				for (let i = range.start; i < range.end; i++) yield range.list.at(i) as T;
			return;
		}
		const start = tailStart(this.length);
		for (let index = 0; index < start; index += WIDTH) yield* this.leafOf(index) as readonly T[];
		yield* this.tail;
	}

	/** A zero-copy range. Like a subvector, it keeps its backing list alive. */
	slice(start = 0, end = this.length): PersistentList<T> {
		const from = Math.min(this.length, Math.max(0, start));
		const to = Math.max(from, Math.min(this.length, end));
		if (from === 0 && to === this.length) return this;
		const ranges = this.ranges ?? [{ list: this, start: 0, end: this.length, offset: 0 }];
		return PersistentList.ranged(
			ranges.flatMap((r) => {
				const a = Math.max(from, r.offset),
					b = Math.min(to, r.offset + r.end - r.start);
				return a < b
					? [
							{
								list: r.list,
								start: r.start + a - r.offset,
								end: r.start + b - r.offset,
								offset: 0,
							},
						]
					: [];
			}),
		);
	}

	/** Join shared ranges without visiting their items. Cost is proportional to range count. */
	concat(...lists: readonly PersistentList<T>[]): PersistentList<T> {
		return PersistentList.ranged(
			[this, ...lists].flatMap(
				(list) => list.ranges ?? [{ list, start: 0, end: list.length, offset: 0 }],
			),
		);
	}

	private static ranged<T>(ranges: readonly Range<T>[]): PersistentList<T> {
		let length = 0;
		const kept = ranges
			.filter((r) => r.end > r.start)
			.map((r) => {
				const next = { ...r, offset: length };
				length += r.end - r.start;
				return next;
			});
		if (kept.length === 0) return PersistentList.empty();
		const first = kept[0];
		if (kept.length === 1 && first && first.start === 0 && first.end === first.list.length)
			return first.list;
		return new PersistentList(length, 0, [], [], kept);
	}

	private rangeAt(index: number): Range<T> | undefined {
		if (index < 0 || index >= this.length || !Number.isInteger(index)) return undefined;
		const ranges = this.ranges ?? [];
		let low = 0,
			high = ranges.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const range = ranges[mid];
			if (range && range.offset <= index) low = mid + 1;
			else high = mid;
		}
		return ranges[low - 1];
	}

	/** Changed indices, skipping shared trie branches; visit counts every compared item. Rebuilt
	 * or composed lists compare their changed ranges, rather than assuming one event per update. */
	*changes(previous: PersistentList<T>, visit?: () => void): Iterable<number> {
		if (this === previous) return;
		if (this.ranges !== undefined || previous.ranges !== undefined) {
			for (let i = 0; i < Math.max(this.length, previous.length); i++) {
				visit?.();
				if (this.at(i) !== previous.at(i)) yield i;
			}
			return;
		}

		function* walk(node: Node, level: number, start: number): Iterable<number> {
			if (node === previous.nodeAt(start, level)) return;
			if (level === 0) {
				for (let i = 0; i < node.length; i++) {
					visit?.();
					if (node[i] !== previous.at(start + i)) yield start + i;
				}
				return;
			}
			const stride = 2 ** level;
			for (let i = 0; i < node.length; i++)
				yield* walk(node[i] as Node, level - BITS, start + i * stride);
		}
		yield* walk(this.root, this.shift, 0);
		yield* walk(this.tail, 0, tailStart(this.length));
		for (let i = this.length; i < previous.length; i++) {
			visit?.();
			yield i;
		}
	}

	private nodeAt(index: number, level: number): Node | undefined {
		if (index >= tailStart(this.length))
			return level === 0 && index === tailStart(this.length) ? this.tail : undefined;
		if (level > this.shift) return undefined;
		let node = this.root;
		for (let at = this.shift; at > level; at -= BITS) {
			const child = node[(index >>> at) & MASK];
			if (!Array.isArray(child)) return undefined;
			node = child;
		}
		return node;
	}

	/** One immutable summary reader. Shared branches reuse their summary across list revisions. */
	static summary<T, S>(
		empty: S,
		item: (value: T) => S,
		join: (a: S, b: S) => S,
	): (list: PersistentList<T>) => S {
		const cache = new WeakMap<Node, S>();
		function walk(node: Node, level: number, start: number, from: number, to: number): S {
			const width = level === 0 ? node.length : node.length * 2 ** level;
			if (to <= start || from >= start + width) return empty;
			const whole = from <= start && to >= start + width;
			if (whole && cache.has(node)) return cache.get(node) as S;
			let value = empty;
			if (level === 0) {
				for (let i = Math.max(0, from - start); i < Math.min(node.length, to - start); i++)
					value = join(value, item(node[i] as T));
			} else
				for (let i = 0; i < node.length; i++)
					value = join(
						value,
						walk(node[i] as Node, level - BITS, start + i * 2 ** level, from, to),
					);
			if (whole) cache.set(node, value);
			return value;
		}
		const read = (list: PersistentList<T>, from = 0, to = list.length): S => {
			if (list.ranges !== undefined) {
				let value = empty;
				for (const r of list.ranges) value = join(value, read(r.list, r.start, r.end));
				return value;
			}
			return join(
				walk(list.root, list.shift, 0, from, to),
				walk(list.tail, 0, tailStart(list.length), from, to),
			);
		};
		return read;
	}

	/** The leaf in the tree that holds `index`. */
	private leafOf(index: number): Node {
		let node = this.root;
		for (let level = this.shift; level > 0; level -= BITS)
			node = node[(index >>> level) & MASK] as Node;
		return node;
	}
}

/** Where the tail starts in a list of `length` items. */
function tailStart(length: number): number {
	return length <= WIDTH ? 0 : ((length - 1) >>> BITS) << BITS;
}

/** `items` in nodes of `WIDTH`, the last one shorter. */
function chunks(items: readonly unknown[]): Node[] {
	const nodes: Node[] = [];
	for (let start = 0; start < items.length; start += WIDTH)
		nodes.push(items.slice(start, start + WIDTH));
	return nodes;
}

/** `node` at `level` with `value` at `index`, copying the path to its leaf. */
function assoc(node: Node, level: number, index: number, value: unknown): Node {
	const copy = node.slice();
	if (level === 0) copy[index & MASK] = value;
	else {
		const slot = (index >>> level) & MASK;
		copy[slot] = assoc(node[slot] as Node, level - BITS, index, value);
	}
	return copy;
}

/** `node` at `level` with the full `tail` of a list of `length` items joined as its next leaf. */
function joined(node: Node, level: number, length: number, tail: Node): Node {
	const copy = node.slice();
	const slot = ((length - 1) >>> level) & MASK;
	const child = node[slot] as Node | undefined;
	if (level === BITS) copy[slot] = tail;
	else if (child === undefined) copy[slot] = path(level - BITS, tail);
	else copy[slot] = joined(child, level - BITS, length, tail);
	return copy;
}

/**
 * `node` at `level` without the last leaf of a list of `length` items whose tail holds one item,
 * or undefined when nothing is left under it.
 */
function withoutLast(node: Node, level: number, length: number): Node | undefined {
	const slot = ((length - 2) >>> level) & MASK;
	const child = level === BITS ? undefined : withoutLast(node[slot] as Node, level - BITS, length);
	if (child === undefined) return slot === 0 ? undefined : node.slice(0, slot);
	const copy = node.slice();
	copy[slot] = child;
	return copy;
}

/** `leaf` under nodes of one child each, from `level` down. */
function path(level: number, leaf: Node): Node {
	return level === 0 ? leaf : [path(level - BITS, leaf)];
}
