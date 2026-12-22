// Current values always travel whole. Immutable appended entries are units in global seq order:
// a window keeps the newest, a page older ones. The full state stays full; cuts only change what
// is saved for a reader. A loaded cut carries its floor even through a whole save and load.
import type { Json } from "@repo/data";
import type { FoldPage, FoldWindow } from "@repo/fold";
import type { ContractRecordsState, OwnedRecords, RecordUnit, StoredValue } from "./records";

const utf8 = new TextEncoder();

/** The saved UTF-8 size of a unit plus its array separator. */
export function entryBytes(unit: RecordUnit): number {
	return utf8.encode(JSON.stringify(unit)).byteLength + 1;
}

/** Every current value and retained immutable unit, keeping the cut of a loaded window. */
export function saveRecords(state: ContractRecordsState): Json {
	return saved(state, state.units, state.earlier);
}

/** Every current value and the newest immutable units within about `bytes`, at least one. */
export function windowRecords(
	state: ContractRecordsState,
	bytes: number,
	floor?: string,
): FoldWindow {
	const current = saved(state, []);
	const currentBytes = utf8.encode(JSON.stringify(current)).byteLength;
	const start = startOf(state.units, state.units.length, bytes - currentBytes);
	const units = state.units.slice(start);
	const earlier = start > 0 ? String(units[0]?.seq) : (state.earlier ?? floor);
	return {
		saved: saved(state, units, earlier),
		...(earlier === undefined ? {} : { earlier }),
		size: currentBytes + state.entryBytes,
	};
}

/** Immutable units strictly before `before`, oldest first; none for a key not in this state. */
export function pageRecords(
	state: ContractRecordsState,
	before: string,
	bytes: number,
): FoldPage | undefined {
	const end = indexOf(state.units, before);
	if (end < 0) return;
	const start = startOf(state.units, end, bytes);
	const units = state.units.slice(start, end);
	const earlier = start > 0 ? String(units[0]?.seq) : state.earlier;
	return {
		page: { states: [], entries: units.map((unit) => ({ ...unit })) },
		...(earlier === undefined ? {} : { earlier }),
	};
}

/** The beginning of a contiguous tail ending at `end`, including one unit whatever its size. */
function startOf(units: readonly RecordUnit[], end: number, bytes: number): number {
	let start = end;
	let size = 0;
	while (start > 0) {
		const unit = units[start - 1];
		if (!unit) break;
		const next = entryBytes(unit);
		if (start < end && size + next > bytes) break;
		size += next;
		start -= 1;
	}
	return start;
}

function indexOf(units: readonly RecordUnit[], before: string): number {
	const seq = Number(before);
	if (String(seq) !== before) return -1;
	let low = 0;
	let high = units.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((units[mid]?.seq ?? Infinity) < seq) low = mid + 1;
		else high = mid;
	}
	return units[low]?.seq === seq ? low : -1;
}

/** Maps save as name/value pairs so names such as `__proto__` stay names, not object fields. */
function saved(state: ContractRecordsState, units: readonly RecordUnit[], earlier?: string): Json {
	return {
		states: [...state.owners].map(([owner, { singletons, keyed }]) => [
			owner,
			{
				singletons: [...singletons].map(([name, value]) => [name, { ...value }]),
				keyed: [...keyed].map(([name, values]) => [
					name,
					[...values].map(([key, value]) => [key, { ...value }]),
				]),
			},
		]),
		entries: units.map((unit) => ({ ...unit })),
		...(earlier === undefined ? {} : { earlier }),
	};
}

/** Reads a full saved state or a cut; any malformed part makes the saved state unreadable. */
export function loadRecords(json: Json): ContractRecordsState | undefined {
	const fields = objectOf(json);
	if (!fields) return;
	const owners = pairs(fields.states, (value): OwnedRecords | undefined => {
		const fields = objectOf(value);
		if (!fields) return;
		const singletons = pairs(fields.singletons, storedOf);
		const keyed = pairs(fields.keyed, (values) => {
			const loaded = pairs(values, storedOf);
			return loaded && new Map(loaded);
		});
		if (!singletons || !keyed) return;
		return { singletons: new Map(singletons), keyed: new Map(keyed), entries: new Map() };
	});
	if (!owners || !Array.isArray(fields.entries)) return;
	const units = (fields.entries as readonly Json[]).map(unitOf);
	if (!units.every((unit) => unit !== undefined)) return;
	let last = 0;
	const earlier = fields.earlier;
	if (earlier !== undefined && (typeof earlier !== "string" || !positive(Number(earlier)))) return;
	const state: ContractRecordsState = {
		owners: new Map(owners),
		units,
		entryBytes: 0,
		...(earlier === undefined ? {} : { earlier: earlier as string }),
	};
	for (const unit of units) {
		if (unit.seq <= last || (earlier !== undefined && unit.seq < Number(earlier))) return;
		last = unit.seq;
		let owner = state.owners.get(unit.owner);
		if (!owner) {
			owner = { singletons: new Map(), keyed: new Map(), entries: new Map() };
			state.owners.set(unit.owner, owner);
		}
		const list = owner.entries.get(unit.entry) ?? [];
		list.push(unit);
		owner.entries.set(unit.entry, list);
		state.entryBytes += entryBytes(unit);
	}
	return state;
}

/** Named pairs, refusing duplicates instead of silently changing their order or value. */
function pairs<T>(
	json: Json | undefined,
	read: (value: Json) => T | undefined,
): [string, T][] | undefined {
	if (!Array.isArray(json)) return;
	const loaded: [string, T][] = [];
	const names = new Set<string>();
	for (const pair of json as readonly Json[]) {
		if (!Array.isArray(pair) || pair.length !== 2) return;
		const [name, value] = pair as readonly Json[];
		const item = value === undefined ? undefined : read(value);
		if (typeof name !== "string" || names.has(name) || item === undefined) return;
		names.add(name);
		loaded.push([name, item]);
	}
	return loaded;
}

function storedOf(json: Json): StoredValue | undefined {
	const fields = objectOf(json);
	if (!fields || !positive(fields.version) || !Object.hasOwn(fields, "value")) return;
	return { version: fields.version, value: fields.value as Json };
}

function unitOf(json: Json): RecordUnit | undefined {
	const fields = objectOf(json);
	if (!fields || !positive(fields.seq) || !positive(fields.version)) return;
	if (typeof fields.owner !== "string" || typeof fields.entry !== "string") return;
	if (!Object.hasOwn(fields, "data")) return;
	return {
		owner: fields.owner,
		entry: fields.entry,
		seq: fields.seq,
		version: fields.version,
		data: fields.data as Json,
	};
}

function positive(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 1;
}

function objectOf(json: Json): { readonly [field: string]: Json | undefined } | undefined {
	if (typeof json !== "object" || json === null || Array.isArray(json)) return;
	return json as { readonly [field: string]: Json | undefined };
}
