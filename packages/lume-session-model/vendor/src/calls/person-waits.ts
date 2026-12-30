import type { Json } from "@repo/data";
import type { SessionInfo, SessionStatus } from "../session";
import { asksNothing, type WaitInfo } from "./calls";

// What a wait asks of a person, and what a Session's open waits say of it. Every reader derives
// both from the same facts: a wait's kind and reply mode in its `meta`, and its Session's own row.

/** Whether a wait on a person needs a reply, takes one, or asks for none (a notice). */
export type ReplyMode = "required" | "optional" | "none";

export const replyModes: readonly ReplyMode[] = Object.freeze(["required", "optional", "none"]);

/** What a wait on a person says of itself. */
export interface PersonWait {
	/** The id of its definition on the host's `waits` point; absent for one that names none. */
	readonly kind?: string;
	readonly reply: ReplyMode;
}

/** The `meta` of a wait of `kind`, beside what its maker stores for clients to show. */
export function personWaitMeta(
	{ kind, reply }: Required<PersonWait>,
	meta: { readonly [field: string]: Json } = {},
): { readonly [field: string]: Json } {
	return { ...meta, kind, reply };
}

/**
 * What `wait` asks of a person, or `undefined` when it waits for something else (`asksNothing`).
 * One that asks and records no reply mode needs a reply: its Call goes on with the answer.
 */
export function personWait(wait: Pick<WaitInfo, "schema" | "meta">): PersonWait | undefined {
	const { meta } = wait;
	const { kind, reply } = (
		typeof meta === "object" && meta !== null && !Array.isArray(meta) ? meta : {}
	) as { readonly [field: string]: Json };
	const recorded = replyModes.find((mode) => mode === reply);
	if (recorded === undefined && asksNothing(wait)) return undefined;
	return { ...(typeof kind === "string" ? { kind } : {}), reply: recorded ?? "required" };
}

/** The kind of a root Session's finished run, which no wait is recorded for. */
export const FINISHED_RUN = "finished-run";

/**
 * One thing a Session has for a person: an open wait to `complete`, or its finished run, whose
 * reply is an input. `wait` tells them apart; `kind` does not, since a kind's id is its maker's.
 */
export type AttentionItem =
	| (PersonWait & { readonly wait: string })
	| {
			readonly wait?: undefined;
			readonly kind: typeof FINISHED_RUN;
			readonly reply: "optional";
	  };

/**
 * What a Session has for a person: its open waits on one, and, for an idle Session with no parent
 * that took an input, its finished run, whose reply is optional. Empty for a Session that only
 * works or waits for its own work.
 */
export function attentionOf(
	session: Pick<SessionInfo, "status" | "parent" | "touched">,
	waits: readonly Pick<WaitInfo, "id" | "schema" | "meta">[],
): readonly AttentionItem[] {
	const open = waits.flatMap((wait) => {
		const asked = personWait(wait);
		return asked === undefined ? [] : [{ wait: wait.id, ...asked }];
	});
	const finished =
		session.status === "idle" && session.parent === undefined && session.touched === true;
	return finished ? [...open, { kind: FINISHED_RUN, reply: "optional" }] : open;
}

/** `none`: nothing for a person; `open`: something, not blocking; `blocked`: blocked on a person. */
export type Urgency = "none" | "open" | "blocked";

/**
 * How urgently a Session needs a person: never by what a kind declares, nor by its parent's state.
 * Only a wait that needs a reply can block, when `blocks` says so of the state of the Session
 * that asked. It notifies nobody: each client decides what to do with a change. The package root
 * does not export it: the rule `blocks` stands for is not settled, and a name there would last.
 */
export function urgencyOf(
	session: Parameters<typeof attentionOf>[0],
	waits: Parameters<typeof attentionOf>[1],
	blocks: (asker: { readonly status: SessionStatus }) => boolean,
): Urgency {
	const attention = attentionOf(session, waits);
	if (attention.length === 0) return "none";
	const required = attention.some(({ reply }) => reply === "required");
	return required && blocks({ status: session.status }) ? "blocked" : "open";
}
