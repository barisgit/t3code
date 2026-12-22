import type { Fold, FoldPage } from "@repo/fold";
import type {
	PageOptions,
	SessionEvent,
	SessionEventType,
	WatchItem,
	WatchOptions,
} from "./session";

// A fold of one Session's events, positioned by the Session's own cursor, so a host that serves the
// fold and a client that reads on from the host's snapshot resume after the same event.

/** A page of a unit the served fold's state does not hold (`Session.page`). */
export class UnknownUnitError extends Error {
	readonly fold: string;
	readonly before: string;

	constructor(fold: string, before: string) {
		super(`Fold ${fold} holds no unit ${before}.`);
		this.name = "UnknownUnitError";
		this.fold = fold;
		this.before = before;
	}
}

/**
 * A watch of a fold its Session's host does not serve (`unserved-fold`), or serves at another
 * version than the one asked for (`unserved-version`, with the version it serves). The reader folds
 * the Session's `events()` with its own code instead.
 */
export class UnservedFoldError extends Error {
	readonly reason: "unserved-fold" | "unserved-version";
	readonly fold: string;
	readonly version: number;
	/** The version served, when the one who refused knows it; a remote refusal does not carry it. */
	readonly served: number | undefined;

	constructor(
		reason: "unserved-fold" | "unserved-version",
		fold: string,
		version: number,
		served?: number,
	) {
		super(
			reason === "unserved-fold"
				? `Fold ${fold} is not served.`
				: `Fold ${fold} is not served at version ${version}${served === undefined ? "" : `; it is at ${served}`}.`,
		);
		this.name = "UnservedFoldError";
		this.reason = reason;
		this.fold = fold;
		this.version = version;
		this.served = served;
	}
}

/**
 * A fold of one Session's events that may name the event types it reads. A reader resumes it after
 * the Session's cursor (`atSessionCursor`), not the fold's `position`, so a fold needs none.
 */
export interface SessionFold<S> extends Fold<S, SessionEvent> {
	/** The types the fold reads; a Session sends no other. */
	readonly types?: readonly SessionEventType[];
}

/**
 * Where `event` stands in its Session's stream for a reader to resume after: a recorded event's
 * `cursor`, or `caught-up`'s `head`, which moves a filtered reader past the events it left out.
 */
export function sessionCursor(event: SessionEvent): string | undefined {
	if ("cursor" in event) return event.cursor;
	return event.type === "caught-up" ? event.head : undefined;
}

/**
 * `fold` positioned by the Session's cursor, which is what `events({ after })` and
 * `watch({ after })` resume after, whatever position the fold gives or lacks. Name, version and
 * saved state, window, pages and the inputs it finds outside its state stay the fold's, so its
 * snapshots load on either side.
 */
export function atSessionCursor<S>(fold: Fold<S, SessionEvent>): Fold<S, SessionEvent> {
	return {
		name: fold.name,
		version: fold.version,
		initial: () => fold.initial(),
		step: (state, event) => fold.step(state, event),
		position: sessionCursor,
		save: (state) => fold.save(state),
		load: (saved) => fold.load(saved),
		...(fold.window === undefined ? {} : { window: fold.window.bind(fold) }),
		...(fold.page === undefined ? {} : { page: fold.page.bind(fold) }),
		...(fold.outside === undefined ? {} : { outside: fold.outside.bind(fold) }),
	};
}

/** The watch of a Session whose owner serves no fold: its first read rejects, as unserved. */
export function servesNoFold(options: WatchOptions): AsyncIterable<WatchItem> {
	const refused = () =>
		Promise.reject(new UnservedFoldError("unserved-fold", options.fold, options.version));
	return { [Symbol.asyncIterator]: () => ({ next: refused }) };
}

/** The page of a Session whose owner serves no fold: it rejects, as unserved. */
export function pagesNoFold(options: PageOptions): Promise<FoldPage> {
	return Promise.reject(new UnservedFoldError("unserved-fold", options.fold, options.version));
}
