// Contract records in a Session's log: each state write and each entry append an extension makes
// is one entry, owned by the extension's id, of kind `contract.state` or `contract.entry`. A host
// and a client fold the same entries with `contractRecords` to the same stored values; neither the
// fold nor the format upgrades or validates a value, which only the contract that declared it can.
import { isJsonValue, type Json } from "@repo/data";
import type { SessionFold } from "./fold";
import { entryBytes, loadRecords, pageRecords, saveRecords, windowRecords } from "./records-saved";
import type { Entry } from "./session";

/** The kind of a state write's entry. */
export const CONTRACT_STATE = "contract.state";
/** The kind of an entry append's entry. */
export const CONTRACT_ENTRY = "contract.entry";
/** The version of the record format, written as `v` into every record's data. */
export const RECORD_FORMAT = 1;

/**
 * A state write's data: the state's name, the version its declaration had at the write, the key of
 * a keyed collection's write, and the value or that the key was deleted.
 */
export type StateRecord =
	| {
			readonly v: typeof RECORD_FORMAT;
			readonly state: string;
			readonly version: number;
			readonly key?: string;
			readonly value: Json;
	  }
	| {
			readonly v: typeof RECORD_FORMAT;
			readonly state: string;
			readonly version: number;
			readonly key: string;
			readonly deleted: true;
	  };

/** An entry append's data: the entry kind's name, its declaration's version, and the data. */
export interface EntryRecordData {
	readonly v: typeof RECORD_FORMAT;
	readonly entry: string;
	readonly version: number;
	readonly data: Json;
}

/** A value as it was stored: the version it was written at, and the value. */
export interface StoredValue {
	readonly version: number;
	readonly value: Json;
}

/** One key's stored value of a keyed collection. */
export interface StoredKeyedValue extends StoredValue {
	readonly key: string;
}

/** One stored record of an entry kind: its seq in the log, its version and its data. */
export interface StoredEntry {
	readonly seq: number;
	readonly version: number;
	readonly data: Json;
}

/** One owner's state and entry records, by name. */
export interface OwnedRecords {
	readonly singletons: Map<string, StoredValue>;
	/** A Map keeps insertion order, and a deleted key is removed, so a rewrite goes last. */
	readonly keyed: Map<string, Map<string, StoredValue>>;
	readonly entries: Map<string, StoredEntry[]>;
}

/** The contract records of one Session's log so far, by owner; read it with the `stored*` reads. */
export interface ContractRecordsState {
	readonly owners: Map<string, OwnedRecords>;
	/** Immutable appends in global log order, shared with the per-kind lists. */
	readonly units: RecordUnit[];
	/** UTF-8 JSON bytes of the immutable units, maintained at append, not scanned at a read. */
	entryBytes: number;
	/** The oldest retained entry when older entries were omitted by a saved window. */
	readonly earlier?: string;
}

/** One immutable entry unit, named by its seq across every owner and kind. */
export interface RecordUnit extends StoredEntry {
	readonly owner: string;
	readonly entry: string;
}

/** Raise when what the saved state means changes: a snapshot of another version is folded again. */
export const CONTRACT_RECORDS_VERSION = 2;

/**
 * Folds one Session's `entry` events in log order into its contract records: a singleton's latest
 * stored value, a keyed collection's keys in the order each was first written since its last
 * delete, each with its latest stored value, and an entry kind's records. Every other event, and
 * an entry of these kinds whose data is not of the record format, is skipped, never thrown on. A
 * host serves it through `Session.watch`, and a client folds `watch` or `events()` with it.
 *
 * @example Illustrative
 * const records = folder(contractRecords);
 * for await (const event of session.events({ types: ["entry"], live: false })) records.read(event);
 * storedValue(records.state, "notes", "count"); // { version: 1, value: 2 }
 */
export const contractRecords: SessionFold<ContractRecordsState> = {
	name: "contract.records",
	version: CONTRACT_RECORDS_VERSION,
	types: ["entry"],
	initial: () => ({ owners: new Map(), units: [], entryBytes: 0 }),
	step: (state, event) => event.type === "entry" && readEntry(state, event.entry),
	save: saveRecords,
	load: loadRecords,
	window: windowRecords,
	page: pageRecords,
};

/** The latest stored value of `owner`'s singleton `state`, none when it was never written. */
export function storedValue(
	records: ContractRecordsState,
	owner: string,
	state: string,
): StoredValue | undefined {
	return records.owners.get(owner)?.singletons.get(state);
}

/** The stored value of `key` in `owner`'s keyed `state`, none when the key holds none. */
export function storedKey(
	records: ContractRecordsState,
	owner: string,
	state: string,
	key: string,
): StoredValue | undefined {
	return records.owners.get(owner)?.keyed.get(state)?.get(key);
}

/** Every key of `owner`'s keyed `state` holding a value, first written since its delete first. */
export function storedKeys(
	records: ContractRecordsState,
	owner: string,
	state: string,
): readonly StoredKeyedValue[] {
	const values = records.owners.get(owner)?.keyed.get(state);
	return [...(values ?? [])].map(([key, stored]) => ({ key, ...stored }));
}

/** Every record of `owner`'s entry kind `entry`, in log order. */
export function storedEntries(
	records: ContractRecordsState,
	owner: string,
	entry: string,
): readonly StoredEntry[] {
	return (records.owners.get(owner)?.entries.get(entry) ?? []).map(({ seq, version, data }) => ({
		seq,
		version,
		data,
	}));
}

/** Folds `entry`; returns whether it was a record. */
function readEntry(records: ContractRecordsState, entry: Entry): boolean {
	if (entry.kind === CONTRACT_STATE) {
		const record = stateRecord(entry.data);
		if (!record) return false;
		write(owned(records, entry.owner), record);
		return true;
	}
	if (entry.kind !== CONTRACT_ENTRY) return false;
	const record = entryRecord(entry.data);
	if (!record) return false;
	const { entries } = owned(records, entry.owner);
	const list = entries.get(record.entry) ?? [];
	const unit: RecordUnit = {
		owner: entry.owner,
		entry: record.entry,
		seq: entry.seq,
		version: record.version,
		data: record.data,
	};
	list.push(unit);
	entries.set(record.entry, list);
	records.units.push(unit);
	records.entryBytes += entryBytes(unit);
	return true;
}

function owned(records: ContractRecordsState, owner: string): OwnedRecords {
	let found = records.owners.get(owner);
	if (!found) {
		found = { singletons: new Map(), keyed: new Map(), entries: new Map() };
		records.owners.set(owner, found);
	}
	return found;
}

function write(owned: OwnedRecords, record: StateRecord): void {
	if (record.key === undefined) {
		if ("value" in record)
			owned.singletons.set(record.state, { version: record.version, value: record.value });
		return;
	}
	const values = owned.keyed.get(record.state) ?? new Map<string, StoredValue>();
	owned.keyed.set(record.state, values);
	if ("deleted" in record) values.delete(record.key);
	else values.set(record.key, { version: record.version, value: record.value });
}

function stateRecord(json: Json): StateRecord | undefined {
	const data = fieldsOf(json);
	if (!data || typeof data.state !== "string" || !isVersion(data.version)) return;
	const { state, version, key } = data;
	if (key !== undefined && typeof key !== "string") return;
	if (data.deleted === true)
		return key === undefined ? undefined : { v: RECORD_FORMAT, state, version, key, deleted: true };
	if (!Object.hasOwn(data, "value") || !isJsonValue(data.value)) return;
	return {
		v: RECORD_FORMAT,
		state,
		version,
		...(key === undefined ? {} : { key }),
		value: data.value,
	};
}

function entryRecord(json: Json): EntryRecordData | undefined {
	const data = fieldsOf(json);
	if (!data || typeof data.entry !== "string" || !isVersion(data.version)) return;
	if (!Object.hasOwn(data, "data") || !isJsonValue(data.data)) return;
	return { v: RECORD_FORMAT, entry: data.entry, version: data.version, data: data.data };
}

/** The fields of an object of the record format, whatever they are; none for other data. */
function fieldsOf(data: Json): { readonly [field: string]: Json | undefined } | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return;
	const fields = data as { readonly [field: string]: Json | undefined };
	return fields.v === RECORD_FORMAT ? fields : undefined;
}

function isVersion(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 1;
}
