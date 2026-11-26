import type { Json, JsonSchema } from "@repo/data";
import {
	type ActionRun,
	type AgentOpen,
	type AgentSession,
	checkedSessionQuery,
	compareRows,
	cursorAfter,
	type DataEntry,
	type HarnessOpen,
	noExtensions,
	noMedia,
	recentPosition,
	type Session,
	type SessionChange,
	type SessionFold,
	type SessionInfo,
	type SessionStatus,
	type SessionWaits,
	type WaitInfo,
} from "@repo/session-model";
import { RemoteError } from "../frames";
import type { Backend } from "../serve/dispatch";
import { type FakeHarness, FakeSession } from "./fake-session";

/** An action a fake backend runs: what it writes is the output, what it returns the result. */
export interface FakeAction {
	readonly description: string;
	readonly input: JsonSchema;
	run(input: Json, write: (text: string) => void): Promise<Json>;
}

export interface FakeBackendOptions {
	readonly agents?: { readonly [name: string]: FakeHarness };
	readonly harnesses?: { readonly [name: string]: FakeHarness };
	readonly actions?: { readonly [name: string]: FakeAction };
	readonly data?: readonly DataEntry[];
	/** The folds its Sessions serve to `watch`. */
	readonly folds?: readonly SessionFold<unknown>[];
}

/**
 * A `Client`-shaped backend over fake Sessions in memory, for dispatch tests and the client
 * examples. `lookups` lists every backend method called, so a test sees that a refused frame
 * reached none.
 */
export class FakeBackend implements Backend {
	readonly lookups: string[] = [];
	readonly #records = new Map<string, FakeSession>();
	readonly #options: FakeBackendOptions;
	/** Each change the feed gives, by its count: the ids it names. */
	readonly #changes: (readonly string[])[] = [];
	readonly #wakers = new Set<() => void>();
	#forks = 0;

	constructor(options: FakeBackendOptions) {
		this.#options = options;
	}

	readonly sessions: Backend["sessions"] = {
		open: ((options: AgentOpen | HarnessOpen) => {
			this.lookups.push("sessions.open");
			return Promise.resolve(this.#open(options));
		}) as {
			(options: AgentOpen): Promise<AgentSession>;
			(options: HarnessOpen): Promise<Session<Json, Json>>;
		},
		get: async (id) => {
			this.lookups.push("sessions.get");
			return this.#record(id).handle(this.#view);
		},
		observe: async (id) => {
			this.lookups.push("sessions.observe");
			return this.#record(id).handle(this.#view);
		},
		list: async (given) => {
			this.lookups.push("sessions.list");
			const {
				parent,
				root,
				workspace,
				checkout,
				status,
				order = "id",
				cursor,
				limit,
			} = checkedSessionQuery(given);
			// Its Sessions have no keys, which a host gives and lowers these filters to.
			if (workspace !== undefined || checkout !== undefined)
				throw new RemoteError("invalid", "The fake backend lists no workspace or checkout.");
			const matching = [...this.#records.values()]
				.map((record) => {
					const info = this.#info(record);
					return order === "id"
						? info
						: { ...info, position: recentPosition(record.mark, record.id) };
				})
				.filter(
					(info) =>
						(parent === undefined || info.parent === parent) &&
						(root === undefined || info.root === root) &&
						(status === undefined || info.status === status) &&
						(cursor === undefined ||
							compareRows(info, { id: cursor, position: cursor }, order) > 0),
				)
				.sort((a, b) => compareRows(a, b, order));
			const items = matching.slice(0, limit);
			const last = items.at(-1);
			return matching.length > limit && last
				? { items, cursor: cursorAfter(last, order) }
				: { items };
		},
		summary: async () => {
			this.lookups.push("sessions.summary");
			return { counts: {}, items: [] };
		},
		info: async (id) => {
			this.lookups.push("sessions.info");
			const record = this.#records.get(id);
			return record && this.#info(record);
		},
		changes: (options) => {
			this.lookups.push("sessions.changes");
			return this.#follow(options.after, options.signal);
		},
	};

	readonly data: Backend["data"] = {
		list: async (query = {}) => {
			this.lookups.push("data.list");
			return (this.#options.data ?? [])
				.filter((entry) => entry.key.startsWith(query.prefix ?? ""))
				.sort((a, b) => (a.key < b.key ? -1 : 1));
		},
	};

	/** Stores no media: every read is refused `unavailable`. */
	readonly media: Backend["media"] = {
		read: (query) => {
			this.lookups.push("media.read");
			return noMedia.media.read(query);
		},
	};

	readonly extensions: Backend["extensions"] = {
		describe: () => {
			this.lookups.push("extensions.describe");
			return noExtensions.extensions.describe();
		},
	};

	/** Serves no contract: every call and watch fails `unavailable`. */
	readonly extension: Backend["extension"] = {
		call: (contract) => {
			this.lookups.push("extension.call");
			return noExtensions.extension.call(contract);
		},
		watch: (contract, event) => {
			this.lookups.push("extension.watch");
			return noExtensions.extension.watch(contract, event);
		},
		signInAnswer: () => {
			this.lookups.push("extension.signInAnswer");
			return noExtensions.extension.signInAnswer();
		},
	};

	readonly actions: Backend["actions"] = {
		list: async () => {
			this.lookups.push("actions.list");
			return Object.entries(this.#options.actions ?? {}).map(([name, action]) => ({
				name,
				description: action.description,
				input: action.input,
			}));
		},
		run: (name, input, options = {}) => {
			this.lookups.push("actions.run");
			const action = this.#options.actions?.[name];
			if (action === undefined) throw new RemoteError("not-found", `No action ${name}.`);
			return runAction(action, input, options.signal);
		},
	};

	waits(query: { readonly session: string }): Promise<SessionWaits>;
	waits(query?: { readonly session?: never }): Promise<readonly WaitInfo[]>;
	waits(query?: { readonly session?: string }): Promise<SessionWaits | readonly WaitInfo[]>;
	async waits({
		session,
	}: {
		readonly session?: string;
	} = {}): Promise<SessionWaits | readonly WaitInfo[]> {
		this.lookups.push("waits");
		const value = [...this.#records.values()]
			.filter((record) => session === undefined || record.id === session)
			.flatMap((record) => [...record.waits.values()].map(({ info }) => info));
		return session === undefined ? value : { value, behind: false };
	}

	async complete(wait: string, value: Json) {
		this.lookups.push("complete");
		for (const record of this.#records.values()) {
			const outcome = record.complete(wait, value);
			if (outcome !== "no-such-wait") return outcome;
		}
		return "no-such-wait" as const;
	}

	/** Records a Session directly, as one a test starts in a given state (`held`, a child). */
	seed(options: {
		id: string;
		harness: string;
		parent?: string;
		meta?: Json;
		status?: SessionStatus;
	}): void {
		const body = this.#body(options.harness);
		const record = new FakeSession({ ...options, body });
		if (options.status !== undefined) record.status = options.status;
		this.#add(record);
	}

	/** Tells the change feed that these Sessions changed, as a write to them would. */
	changed(...ids: string[]): void {
		this.#changes.push(ids);
		for (const wake of [...this.#wakers]) wake();
	}

	/** The record behind a Session, for a test that reads or changes it directly. */
	record(id: string): FakeSession {
		return this.#record(id);
	}

	readonly #view = {
		folds: (): readonly SessionFold<unknown>[] => this.#options.folds ?? [],
		children: (id: string) =>
			[...this.#records.values()].filter((r) => r.parent === id).map((r) => this.#info(r)),
		info: (record: FakeSession) => this.#info(record),
		fork: (source: FakeSession, options: { readonly atSeq?: number; readonly id?: string }) => {
			this.#forks += 1;
			const id = options.id ?? `${source.id}/fork-${this.#forks}`;
			const record = new FakeSession({
				id,
				harness: source.harness.name,
				body: this.#body(source.harness.name),
			});
			record.copyLog(source, options.atSeq);
			this.#add(record);
			return record.handle(this.#view);
		},
	};

	/** The feed: a reset unless `after` is a count of changes it gave, then each change as it comes. */
	async *#follow(after: string | undefined, signal: AbortSignal): AsyncGenerator<SessionChange> {
		let seen = after === undefined ? Number.NaN : Number(after);
		if (!Number.isInteger(seen) || seen < 0 || seen > this.#changes.length) {
			seen = this.#changes.length;
			yield { reset: true, cursor: String(seen) };
		}
		while (!signal.aborted) {
			const ids = this.#changes[seen];
			if (ids === undefined) {
				await new Promise<void>((wake) => {
					const done = () => {
						this.#wakers.delete(done);
						signal.removeEventListener("abort", done);
						wake();
					};
					this.#wakers.add(done);
					signal.addEventListener("abort", done, { once: true });
				});
				continue;
			}
			seen += 1;
			const sessions = ids.flatMap((id) => {
				const record = this.#records.get(id);
				return record ? [this.#info(record)] : [];
			});
			yield { cursor: String(seen), sessions };
		}
	}

	#open(options: AgentOpen | HarnessOpen): Session<Json, Json> {
		const name = "harness" in options ? options.harness : options.agent;
		if (name === undefined)
			throw new RemoteError("invalid", "The fake backend opens agents by name.");
		// Its Sessions record no checkouts, which a host resolves and keys.
		if (options.checkout !== undefined)
			throw new RemoteError("invalid", "The fake backend opens no checkout.");
		const existing = options.id === undefined ? undefined : this.#records.get(options.id);
		if (existing !== undefined) {
			if (existing.harness.name !== name)
				throw new RemoteError("invalid", `${existing.id} runs ${existing.harness.name}.`);
			return existing.handle(this.#view);
		}
		const id = options.id ?? `${name}-${this.#records.size + 1}`;
		const record = new FakeSession({
			id,
			harness: name,
			...(options.parent === undefined ? {} : { parent: options.parent }),
			body: this.#body(name),
		});
		this.#add(record);
		return record.handle(this.#view);
	}

	#body(name: string): FakeHarness {
		const body = this.#options.agents?.[name] ?? this.#options.harnesses?.[name];
		if (body === undefined) throw new RemoteError("not-found", `Nothing is registered as ${name}.`);
		return body;
	}

	#add(record: FakeSession): void {
		this.#records.set(record.id, record);
		this.changed(record.id);
		const parent = record.parent === undefined ? undefined : this.#records.get(record.parent);
		parent?.record("call.child", record.id, { key: `child/${record.id}` }, () => [
			{
				type: "child",
				child: {
					id: record.id,
					harness: record.harness,
					...(record.parent === undefined ? {} : { parent: record.parent }),
					root: this.#root(record),
				},
			},
		]);
	}

	#record(id: string): FakeSession {
		const record = this.#records.get(id);
		if (record === undefined) throw new RemoteError("not-found", `No Session ${id}.`);
		return record;
	}

	#info(record: FakeSession): SessionInfo {
		const ancestors: string[] = [];
		let parent = record.parent;
		while (parent !== undefined) {
			ancestors.unshift(parent);
			parent = this.#records.get(parent)?.parent;
		}
		return record.info({
			root: ancestors[0] ?? record.id,
			ancestors,
			children: this.#view.children(record.id).length,
		});
	}

	#root(record: FakeSession): string {
		const parent = record.parent === undefined ? undefined : this.#records.get(record.parent);
		return parent === undefined ? record.id : this.#root(parent);
	}
}

/** Runs an action, buffering its output for a reader that may come late or leave early. */
function runAction(action: FakeAction, input: Json, signal?: AbortSignal): ActionRun {
	const written: string[] = [];
	let finished = false;
	let wake: () => void = () => undefined;
	const write = (text: string) => {
		written.push(text);
		wake();
	};
	signal?.addEventListener("abort", () => wake(), { once: true });
	const result = action.run(input, write).finally(() => {
		finished = true;
		wake();
	});
	async function* output(): AsyncGenerator<string> {
		let read = 0;
		while (signal?.aborted !== true) {
			const next = written[read];
			if (next !== undefined) {
				read += 1;
				yield next;
				continue;
			}
			if (finished) return;
			await new Promise<void>((done) => {
				wake = done;
			});
		}
	}
	return { output: output(), result };
}
