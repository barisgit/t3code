import type {
	CommandCompleteResult,
	CommandDescriptor,
	CommandInvokeInput,
	CommandInvokeResult,
	CommandScopeContext,
	CommandStepSuggestions,
	JsonValue,
} from "@repo/protocol";
import { type Connection, ProtocolRequestError } from "../connection/connection";
import {
	applyCommandDelta,
	applyCommandSnapshot,
	type CommandCatalogState,
	commandCatalogClosed,
	commandCatalogRecovering,
	initialCommandCatalog,
} from "./commands";

export type CommandCatalogListener = (state: CommandCatalogState) => void;

type Continuation = {
	readonly command: CommandDescriptor;
	readonly suggestions?: CommandStepSuggestions;
};

/** The connection a command scope lives on, or undefined when the catalog stays where it is. */
export type ScopeConnection = (scope: CommandScopeContext) => Connection | undefined;

/**
 * One scoped command subscription. State is derived only from protocol DTOs;
 * every dispatch is pinned to the selected canonical id and command revision.
 */
export class CommandCatalogClient {
	/** The connection the current scope lives on; each subscription picks it again. */
	#connection: Connection;
	readonly #connectionOf: ScopeConnection;
	readonly #listeners = new Set<CommandCatalogListener>();
	readonly #continuations = new Map<string, Continuation>();
	readonly #descriptorLifecycles = new WeakMap<CommandDescriptor, number>();
	readonly #onClose: (client: CommandCatalogClient) => void;
	#state: CommandCatalogState;
	#subscriptionId: string | undefined;
	#stream: Awaited<ReturnType<Connection["observeCommands"]>> | undefined;
	/**
	 * Delta pumps still running; recovery starts the next pump from inside the current one, so two
	 * may overlap. Each records its failure as it settles, so none is an unhandled rejection, and
	 * `close` joins them all and rethrows a failure.
	 */
	readonly #pumps = new Set<Promise<void>>();
	#pumpFailure: { readonly error: unknown } | undefined;
	#lifecycle = 0;
	#descriptorLifecycle = 0;
	#closed = false;
	/** The first close's teardown; every later close returns it, so none resolves before it. */
	#closing: Promise<void> | undefined;

	private constructor(
		connection: Connection,
		connectionOf: ScopeConnection,
		scope: CommandScopeContext,
		onClose: (client: CommandCatalogClient) => void,
	) {
		this.#connection = connection;
		this.#connectionOf = connectionOf;
		this.#state = initialCommandCatalog(scope);
		this.#onClose = onClose;
	}

	/**
	 * `connectionOf` names the connection a scope lives on, undefined to stay on the current one; it
	 * is asked again whenever the scope is replaced, since an attachment's connection depends on its
	 * Session's family.
	 */
	static async create(
		connection: Connection,
		connectionOf: ScopeConnection,
		scope: CommandScopeContext,
		onClose: (client: CommandCatalogClient) => void,
	): Promise<CommandCatalogClient> {
		const client = new CommandCatalogClient(connection, connectionOf, scope, onClose);
		await client.#subscribe(client.#lifecycle);
		return client;
	}

	get state(): CommandCatalogState {
		return this.#state;
	}

	get scope(): CommandScopeContext {
		return this.#state.scope;
	}

	onChange(listener: CommandCatalogListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async replaceScope(scope: CommandScopeContext): Promise<void> {
		if (this.#closed) return;
		const { promise } = this.#startScopeReplacement(scope);
		await promise;
	}

	async complete(
		command: CommandDescriptor,
		input: {
			readonly rawText: string;
			readonly cursor: number;
			readonly query?: string;
			readonly mode?: string;
		},
	): Promise<CommandCompleteResult> {
		if (!this.#isCurrent(command)) return this.#stale();

		const result = await this.#connection.request("command.complete", {
			commandId: command.id,
			commandRevision: command.commandRevision,
			scope: this.#state.scope,
			...input,
		});
		return this.#isCurrent(command) ? result : this.#stale();
	}

	/** Re-query a live step through its own command revision and scoped catalog. */
	async completeStep(
		command: CommandDescriptor,
		continuationId: string,
		query: string,
	): Promise<CommandCompleteResult> {
		const step = this.#continuations.get(continuationId);
		if (step?.suggestions === undefined || !sameCommandRevision(step.command, command))
			return this.#stale();
		const prefix = step.suggestions.prefix;
		const rawText = prefix === "" ? query : `${prefix} ${query}`;
		const result = await this.complete(command, { rawText, cursor: rawText.length, query });
		return this.#continuations.get(continuationId) === step ? result : this.#stale();
	}

	async invoke(
		command: CommandDescriptor,
		input: CommandInvokeInput,
	): Promise<CommandInvokeResult> {
		if (!this.#isCurrent(command)) return this.#stale();
		const dispatched =
			input.type === "text" ? undefined : this.#continuations.get(input.continuationId);
		if (input.type !== "text") {
			if (dispatched === undefined || !sameCommandRevision(dispatched.command, command))
				return this.#stale();
		}

		const scope = this.#state.scope;
		const subscriptionId = this.#subscriptionId;
		const result = await this.#connection.request("command.invoke", {
			commandId: command.id,
			commandRevision: command.commandRevision,
			scope,
			...(subscriptionId === undefined ? {} : { subscriptionId }),
			input,
		});

		if (!this.#isCurrent(command)) {
			if (
				!result.ok ||
				(result.outcome.type !== "needs_input" && result.outcome.type !== "pending")
			)
				return result;
			await this.#connection
				.request("command.invoke", {
					commandId: command.id,
					commandRevision: command.commandRevision,
					scope,
					...(subscriptionId === undefined ? {} : { subscriptionId }),
					input: { type: "cancel", continuationId: result.outcome.continuationId },
				})
				.catch(() => undefined);
			return this.#stale(false);
		}

		// A refresh redraws the step under its own id and never ends it: a failure leaves whatever
		// the user's own input is doing to the step to that input's result. Its answer counts only
		// while the step it was asked for is still the tracked one; a continue, back or cancel that
		// settled meanwhile owns the step, and a late redraw must not track it again.
		if (input.type === "refresh" && this.#continuations.get(input.continuationId) !== dispatched)
			return this.#stale(false);
		this.#track(command, input, result);
		return result;
	}

	/** Forgets the step `input` answered unless it stays correctable, and tracks the step `result` opens. */
	#track(command: CommandDescriptor, input: CommandInvokeInput, result: CommandInvokeResult): void {
		if (
			input.type !== "text" &&
			input.type !== "refresh" &&
			(result.ok || !["invalid_arguments", "unavailable", "forbidden"].includes(result.error.code))
		)
			this.#continuations.delete(input.continuationId);
		if (result.ok && (result.outcome.type === "needs_input" || result.outcome.type === "pending")) {
			const tracked = {
				command,
				...(result.outcome.type !== "needs_input" || result.outcome.suggestions === undefined
					? {}
					: { suggestions: { ...result.outcome.suggestions } }),
			};
			// A redraw keeps the record a row query in flight is checked against, unless the redraw
			// moved the rows' prefix.
			const kept = this.#continuations.get(result.outcome.continuationId);
			const redrawn = input.type === "refresh" && kept !== undefined && sameRows(kept, tracked);
			if (!redrawn) this.#continuations.set(result.outcome.continuationId, tracked);
		}
	}

	continue(
		command: CommandDescriptor,
		continuationId: string,
		values: JsonValue,
	): Promise<CommandInvokeResult> {
		return this.invoke(command, { type: "continue", continuationId, values });
	}

	cancel(command: CommandDescriptor, continuationId: string): Promise<CommandInvokeResult> {
		return this.invoke(command, { type: "cancel", continuationId });
	}

	/** Returns one step; only meaningful for outcomes that advertised `back: true`. */
	back(command: CommandDescriptor, continuationId: string): Promise<CommandInvokeResult> {
		return this.invoke(command, { type: "back", continuationId });
	}

	/**
	 * Asks the host to redraw a step that advertised `refresh: true`; resolves when it has, with
	 * the step under the same `continuationId`. A failure leaves the step as it was.
	 */
	refresh(command: CommandDescriptor, continuationId: string): Promise<CommandInvokeResult> {
		return this.invoke(command, { type: "refresh", continuationId });
	}

	close(): Promise<void> {
		this.#closing ??= this.#closeAndJoin();
		return this.#closing;
	}

	/** Internal attachment-recovery hook; unrelated scopes are left intact. */
	replaceAttachment(retired: string, fresh: string): void {
		if (this.#state.scope.attachmentId !== retired) return;
		const { lifecycle, promise } = this.#startScopeReplacement({
			...this.#state.scope,
			attachmentId: fresh,
		});

		void promise.catch(() => {
			if (!this.#closed && lifecycle === this.#lifecycle)
				this.#setState(commandCatalogClosed(this.#state));
		});
	}

	/** Internal attachment teardown hook; resolves once a catalog scoped to it has closed. */
	closeAttachment(attachmentId: string): Promise<void> {
		if (this.#state.scope.attachmentId !== attachmentId) return Promise.resolve();
		return this.close();
	}

	/**
	 * Once every pump has ended, rejects with a closed-state listener's failure, else with the first
	 * pump failure.
	 */
	async #closeAndJoin(): Promise<void> {
		let failure: { readonly error: unknown } | undefined;
		try {
			await this.#shutdown();
		} catch (error) {
			failure = { error };
		}

		// Retiring cancelled the pumps' streams, so they are ending, and none starts once closed. A
		// recovering pump releases its new subscription only as it ends, so close waits even on failure.
		await Promise.all(this.#pumps);
		failure ??= this.#pumpFailure;
		if (failure !== undefined) throw failure.error;
	}

	/** Closes without joining the pumps, so a pump itself may close the catalog. */
	async #shutdown(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#lifecycle += 1;
		this.#continuations.clear();

		await this.#retire();
		try {
			this.#setState(commandCatalogClosed(this.#state));
		} finally {
			// A throwing listener must not leave the closed catalog owned by its client.
			this.#onClose(this);
		}
	}

	#startScopeReplacement(scope: CommandScopeContext): {
		readonly lifecycle: number;
		readonly promise: Promise<void>;
	} {
		const lifecycle = ++this.#lifecycle;
		this.#invalidate(scope);
		return {
			lifecycle,
			promise: this.#finishScopeReplacement(lifecycle),
		};
	}

	async #finishScopeReplacement(lifecycle: number): Promise<void> {
		await this.#retire();
		if (!this.#closed && lifecycle === this.#lifecycle) await this.#subscribe(lifecycle);
	}

	async #subscribe(lifecycle: number): Promise<void> {
		this.#connection = this.#connectionOf(this.#state.scope) ?? this.#connection;
		const result = await this.#connection.request("command.subscribe", {
			scope: this.#state.scope,
		});

		if (this.#closed || lifecycle !== this.#lifecycle) {
			await this.#connection
				.request("command.unsubscribe", { subscriptionId: result.subscriptionId })
				.catch(() => undefined);
			return;
		}

		this.#subscriptionId = result.subscriptionId;
		this.#setState(applyCommandSnapshot(this.#state, result.snapshot));
		this.#markCurrentDescriptors();

		let stream: Awaited<ReturnType<Connection["observeCommands"]>>;
		try {
			stream = await this.#connection.observeCommands({
				subscriptionId: result.subscriptionId,
				cursor: result.cursor,
			});
		} catch (error) {
			if (this.#subscriptionId === result.subscriptionId) this.#subscriptionId = undefined;
			await this.#connection
				.request("command.unsubscribe", { subscriptionId: result.subscriptionId })
				.catch(() => undefined);
			throw error;
		}

		if (this.#closed || lifecycle !== this.#lifecycle) {
			stream.cancel();
			return;
		}

		this.#stream = stream;
		this.#startPump(stream, lifecycle);
	}

	#startPump(stream: Awaited<ReturnType<Connection["observeCommands"]>>, lifecycle: number): void {
		const pump: Promise<void> = this.#run(stream, lifecycle).then(
			() => {
				this.#pumps.delete(pump);
			},
			(error: unknown) => {
				this.#pumps.delete(pump);
				this.#pumpFailure ??= { error };
			},
		);
		this.#pumps.add(pump);
	}

	async #run(
		stream: Awaited<ReturnType<Connection["observeCommands"]>>,
		lifecycle: number,
	): Promise<void> {
		try {
			for (;;) {
				for await (const delta of stream) {
					if (this.#closed || lifecycle !== this.#lifecycle) return;
					const applied = applyCommandDelta(this.#state, delta);
					if (applied.resetRequired) {
						await this.#recover(lifecycle);
						return;
					}
					this.#setState(applied.state);
					this.#markCurrentDescriptors();
					this.#pruneContinuations();
				}

				if (this.#closed || lifecycle !== this.#lifecycle) return;
				const result = await stream.completion;
				if (result.type !== "reset_required") {
					await this.#shutdown();
					return;
				}

				await this.#recover(lifecycle);
				return;
			}
		} catch (error) {
			if (!this.#closed && lifecycle === this.#lifecycle) await this.#shutdown();
			throw error;
		}
	}

	async #recover(lifecycle: number): Promise<void> {
		if (this.#closed || lifecycle !== this.#lifecycle) return;

		const next = ++this.#lifecycle;
		try {
			this.#invalidate(this.#state.scope);
			await this.#retire();
			if (!this.#closed && next === this.#lifecycle) await this.#subscribe(next);
		} catch (error) {
			// After a worker loss the new worker does not know the attachment this scope names, and
			// the attachment's own recovery replaces the scope or closes this catalog.
			if (
				error instanceof ProtocolRequestError &&
				error.error.code === "forbidden" &&
				this.#state.scope.attachmentId !== undefined &&
				!this.#closed &&
				next === this.#lifecycle
			)
				return;
			// Recovery owns the new lifecycle; the old pump must not close a newer replacement.
			if (!this.#closed && next === this.#lifecycle) await this.#shutdown();
			throw error;
		}
	}

	#invalidate(scope: CommandScopeContext): void {
		this.#descriptorLifecycle += 1;
		this.#continuations.clear();
		this.#setState(commandCatalogRecovering(this.#state, scope));
	}

	async #retire(): Promise<void> {
		this.#stream?.cancel();
		this.#stream = undefined;

		const subscriptionId = this.#subscriptionId;
		this.#subscriptionId = undefined;
		if (subscriptionId !== undefined)
			await this.#connection
				.request("command.unsubscribe", { subscriptionId })
				.catch(() => undefined);
	}

	#isCurrent(command: CommandDescriptor): boolean {
		const current = this.#state.byId.get(command.id);
		return (
			!this.#closed &&
			this.#state.status === "live" &&
			this.#descriptorLifecycles.get(command) === this.#descriptorLifecycle &&
			current !== undefined &&
			sameCommandRevision(current, command)
		);
	}

	#markCurrentDescriptors(): void {
		for (const command of this.#state.commands)
			this.#descriptorLifecycles.set(command, this.#descriptorLifecycle);
	}

	#pruneContinuations(): void {
		for (const [id, continuation] of this.#continuations)
			if (!this.#isCurrent(continuation.command)) this.#continuations.delete(id);
	}

	#stale(retryable = true): CommandInvokeResult & CommandCompleteResult {
		return {
			ok: false,
			error: {
				code: "stale_command",
				message: "Command selection is no longer current",
				...(this.#state.catalogRevision === undefined
					? {}
					: { catalogRevision: this.#state.catalogRevision }),
				retryable,
			},
		};
	}

	#setState(state: CommandCatalogState): void {
		if (state === this.#state) return;
		this.#state = state;
		for (const listener of [...this.#listeners]) listener(state);
	}
}

function sameCommandRevision(left: CommandDescriptor, right: CommandDescriptor): boolean {
	return left.id === right.id && left.commandRevision === right.commandRevision;
}

/** Whether two tracked steps ask the same rows of the same command revision. */
function sameRows(left: Continuation, right: Continuation): boolean {
	return (
		sameCommandRevision(left.command, right.command) &&
		left.suggestions?.field === right.suggestions?.field &&
		left.suggestions?.prefix === right.suggestions?.prefix
	);
}
