import type { Json } from "@repo/data";
import type { FoldPage } from "@repo/fold";
import {
	type CloseOptions,
	type EventsOptions,
	isEventsOptions,
	type PageOptions,
	type RunningSelection,
	type SendOptions,
	type Session,
	type SessionEvent,
	type SessionOp,
	type Submission,
	type SubmissionOp,
	UnknownUnitError,
	UnservedFoldError,
	type WatchItem,
	type WatchOptions,
} from "@repo/session-model";
import {
	RemoteError,
	type SessionFrame,
	type SessionValue,
	type SubmissionFrame,
	type SubmissionValue,
} from "@repo/wire";
import type { Link } from "./link";
import { type Outcome, unwrap } from "./request";

type Args<M extends SessionOp> = Extract<SessionFrame, { readonly method: M }>["args"];

/** A view's streams end with the view: the caller's signal, joined with the handle's own. */
function joined(signal: AbortSignal | undefined, view: AbortSignal): AbortSignal {
	return signal === undefined ? view : AbortSignal.any([signal, view]);
}

/**
 * A Submission over the wire, named by its key. `accepted()` is the `send` frame's receipt when this
 * client sent it, otherwise a request for it. Every other call on a Submission this client sent
 * waits for that receipt: frames are answered concurrently, so one sent at once could reach the
 * server before the item exists. A refused send fails them with its error.
 */
export class RemoteSubmission<O> implements Submission<O> {
	readonly key: string;
	readonly #link: Link;
	readonly #session: string;
	readonly #attachment: string | undefined;
	readonly #view: AbortSignal;
	readonly #admission: Promise<Outcome> | undefined;

	constructor(
		link: Link,
		at: {
			readonly session: string;
			readonly key: string;
			readonly view: AbortSignal;
			readonly attachment?: string | undefined;
		},
		admission?: Promise<Outcome>,
	) {
		this.#link = link;
		this.#session = at.session;
		this.#attachment = at.attachment;
		this.key = at.key;
		this.#view = at.view;
		this.#admission = admission;
	}

	async #admitted(): Promise<void> {
		if (this.#admission !== undefined) unwrap(await this.#admission);
	}

	// The value is what the server's dispatch encoded for this method (`SubmissionValue`).
	async #call<M extends SubmissionOp>(method: M): Promise<SubmissionValue<M>> {
		await this.#admitted();
		const frame = {
			op: "submission",
			session: this.#session,
			key: this.key,
			...(this.#attachment === undefined ? {} : { attachment: this.#attachment }),
			method,
		};
		return (await this.#link.call(frame as SubmissionFrame)) as SubmissionValue<M>;
	}

	async accepted() {
		if (this.#admission === undefined) return this.#call("accepted");
		return unwrap(await this.#admission) as SubmissionValue<"accepted">;
	}

	async result(): Promise<O> {
		// `O` is what this Session's harness returns, as data; the wire carries it unchanged.
		return (await this.#call("result")) as O;
	}

	events(options?: { readonly signal?: AbortSignal }): AsyncIterable<SessionEvent> {
		const frame = {
			op: "submission",
			session: this.#session,
			key: this.key,
			...(this.#attachment === undefined ? {} : { attachment: this.#attachment }),
			method: "events",
		} as const;
		return this.#link.events(frame, joined(options?.signal, this.#view), this.#admission);
	}

	withdraw() {
		return this.#call("withdraw");
	}

	async abort(): Promise<void> {
		await this.#call("abort");
	}
}

/**
 * A Session over one fixed link. Explicit handles own their attachment; observers only read.
 */
export class RemoteSession<I = Json, O = Json> implements Session<I, O> {
	readonly id: string;
	readonly #link: Link;
	readonly #view = new AbortController();
	readonly #attachment: string | undefined;
	readonly #retired: (() => void) | undefined;
	#closing: Promise<void> | undefined;

	constructor(link: Link, id: string, attachment?: string) {
		this.#link = link;
		this.id = id;
		this.#attachment = attachment;
		this.#retired = attachment === undefined ? undefined : link.retain(id, attachment);
	}

	// The value is what the server's dispatch encoded for this method (`SessionValue`).
	async #call<M extends SessionOp>(method: M, args: Args<M>): Promise<SessionValue<M>> {
		const frame = {
			op: "session",
			session: this.id,
			...(this.#attachment === undefined ? {} : { attachment: this.#attachment }),
			method,
			args,
		} as SessionFrame;
		return (await this.#link.call(frame)) as SessionValue<M>;
	}

	info() {
		return this.#call("info", []);
	}

	/**
	 * Sends at once, under the caller's key or a fresh one, so the item can be observed again by key
	 * and a repeated frame is a duplicate. The receipt arrives once the server has admitted it.
	 */
	send(input: I, options: SendOptions = {}): Submission<O> {
		const attachment = this.#attachment;
		if (attachment === undefined) throw new RemoteError("invalid", "This Session is not attached.");
		const key = options.key ?? crypto.randomUUID();
		const admission = this.#link.outcome({
			op: "session",
			session: this.id,
			method: "send",
			attachment,
			// `I` is this Session's input as data; the wire carries it unchanged.
			args: [input as Json, { ...options, key }],
		});
		const at = { session: this.id, key, view: this.#view.signal, attachment: this.#attachment };
		return new RemoteSubmission<O>(this.#link, at, admission);
	}

	submission(key: string): Submission<O> {
		return new RemoteSubmission<O>(this.#link, {
			session: this.id,
			key,
			view: this.#view.signal,
			attachment: this.#attachment,
		});
	}

	inbox() {
		return this.#call("inbox", []);
	}

	waits() {
		return this.#call("waits", []);
	}

	complete(...args: Parameters<Session<I, O>["complete"]>) {
		return this.#call("complete", args);
	}

	children() {
		return this.#call("children", []);
	}

	history(...args: Parameters<Session<I, O>["history"]>) {
		return this.#call("history", args);
	}

	/** Resumes after the position `after` names; each event is relayed as the server sent it. */
	events(...args: Parameters<Session<I, O>["events"]>) {
		const [options = {}] = args;
		// Anything but an options object crosses as it is, for the server to refuse as `invalid`:
		// stripping the signal from it would turn it into no options.
		const valid = isEventsOptions(options);
		const { signal, ...rest } = valid ? options : ({} as EventsOptions);
		const frame = {
			op: "session",
			session: this.id,
			method: "events",
			...(this.#attachment === undefined ? {} : { attachment: this.#attachment }),
			args: [valid ? rest : options],
		} as const;
		return this.#link.events(frame, joined(signal, this.#view.signal));
	}

	/** The served fold's snapshot and the events after it; an unserved fold rejects as in process. */
	watch({ signal, ...options }: WatchOptions): AsyncIterable<WatchItem> {
		const frame = {
			op: "session",
			session: this.id,
			...(this.#attachment === undefined ? {} : { attachment: this.#attachment }),
			method: "watch",
			args: [options],
		} as const;
		return unservedAs(options, this.#link.watch(frame, joined(signal, this.#view.signal)));
	}

	/** The served fold's page; its refusals reject as in process. */
	async page(options: PageOptions): Promise<FoldPage> {
		try {
			return await this.#call("page", [options]);
		} catch (error) {
			throw refusedAs(options, error);
		}
	}

	/** What the Session runs from its next turn; the wire's `null` is nothing resolved. */
	async running(): Promise<RunningSelection | undefined> {
		return (await this.#call("running", [])) ?? undefined;
	}

	calls(...args: Parameters<Session<I, O>["calls"]>) {
		return this.#call("calls", args);
	}

	cancelCall(...args: Parameters<Session<I, O>["cancelCall"]>) {
		return this.#call("cancelCall", args);
	}

	async stop(...args: Parameters<Session<I, O>["stop"]>): Promise<void> {
		await this.#call("stop", args);
	}

	resolve(...args: Parameters<Session<I, O>["resolve"]>) {
		return this.#call("resolve", args);
	}

	recover(...args: Parameters<Session<I, O>["recover"]>) {
		return this.#call("recover", args);
	}

	compact(...args: Parameters<Session<I, O>["compact"]>) {
		return this.#call("compact", args);
	}

	async fork(options?: Parameters<Session<I, O>["fork"]>[0]): Promise<Session<I, O>> {
		const { atSeq, id } = options ?? {};
		const info = await this.#call(
			"fork",
			options === undefined
				? []
				: [{ ...(atSeq === undefined ? {} : { atSeq }), ...(id === undefined ? {} : { id }) }],
		);
		const fork = new RemoteSession<I, O>(this.#link, info.info.id, info.attachment);
		await this.#link.declare(info.info.id, info.attachment);
		return fork;
	}

	async abort(): Promise<void> {
		await this.#call("abort", []);
	}

	/** Ends streams and gives back this handle, optionally requesting resumable stop. */
	close(options?: CloseOptions): Promise<void> {
		if (this.#closing !== undefined) return this.#closing;
		this.#view.abort();
		this.#retired?.();
		// The server detaches every attachment of a connection when it ends, so a plain close has
		// nothing left to give back; a stop cannot be confirmed and still fails.
		const stop = options?.stop === true;
		this.#closing =
			this.#attachment === undefined || (!stop && this.#link.ended)
				? Promise.resolve()
				: this.#call("close", options === undefined ? [] : [options]).then(
						() => undefined,
						(error: unknown) => {
							if (stop || !this.#link.ended) throw error;
						},
					);
		return this.#closing;
	}
}

/**
 * `items`, with the wire's answer for an unserved fold given back as `refusedAs` does, and a server
 * that has no `watch` as one serving no fold.
 */
async function* unservedAs(
	options: Omit<WatchOptions, "signal">,
	items: AsyncIterable<WatchItem>,
): AsyncGenerator<WatchItem> {
	try {
		yield* items;
	} catch (error) {
		if (error instanceof RemoteError && predatesWatch(error))
			throw new UnservedFoldError("unserved-fold", options.fold, options.version);
		throw refusedAs(options, error);
	}
}

/**
 * The error the host gave for the wire's `not-found` answer to a watch or page of a served fold:
 * an unserved fold or version as `UnservedFoldError`, a unit its state lacks as `UnknownUnitError`.
 * Any other error is given back as it is.
 */
function refusedAs(
	options: { readonly fold: string; readonly version: number; readonly before?: string },
	error: unknown,
): unknown {
	if (!(error instanceof RemoteError) || error.code !== "not-found") return error;
	const reason = error.detail?.reason;
	if (reason === "unserved-fold" || reason === "unserved-version")
		return new UnservedFoldError(reason, options.fold, options.version);
	if (reason === "unknown-unit" && options.before !== undefined)
		return new UnknownUnitError(options.fold, options.before);
	return error;
}

/**
 * Whether `error` is how a server from before `watch` refuses it: a Session method it does not
 * know. Such a server names the method only in its message and gives no detail, so the message is
 * matched; a malformed watch is `invalid` with a detail and fails as it is.
 */
function predatesWatch(error: RemoteError): boolean {
	return (
		error.code === "invalid" &&
		error.detail === undefined &&
		error.message === "No Session method watch."
	);
}
