import type { AppProtocolPort, SessionDescriptor, WorkspaceRef } from "@repo/protocol";

/** Each page rereads the store's Sessions, so fewer, larger pages list faster. */
const PAGE = 1000;

/** A `session.list` page the protocol answered with an error. */
export class SessionListError extends Error {}

/**
 * Every Session `session.list` lists for `workspace`, or for every workspace when it is undefined,
 * branches included and executor children left out, newest activity first. Follows the cursor to
 * the end and throws `SessionListError`, naming the protocol error, when a page fails.
 *
 * The listing can move while it pages (a Session gains activity, a new one appears), so a page may
 * repeat a Session an earlier page returned. Each Session appears once, as its latest descriptor,
 * and the result is ordered by that descriptor's activity, not by where the Session was first seen.
 * Sessions with equal activity keep the order the store served them in.
 *
 * `requestId` labels the protocol requests, so a host log can attribute them to the caller.
 */
export async function listAllSessions(
	port: Pick<AppProtocolPort, "request">,
	requestId: string,
	workspace?: WorkspaceRef,
): Promise<SessionDescriptor[]> {
	const listed = new Map<string, SessionDescriptor>();
	let cursor: string | undefined;
	do {
		const page = await port.request({
			id: requestId,
			op: "session.list",
			input: {
				limit: PAGE,
				scope: { kind: "flat" },
				...(workspace === undefined ? {} : { workspace }),
				...(cursor === undefined ? {} : { cursor }),
			},
		});
		if ("error" in page)
			throw new SessionListError(`Sessions could not be listed: ${page.error.message}`);
		for (const session of page.result.items) {
			const prior = listed.get(session.sessionId);
			if (prior === undefined || prior.updatedAt < session.updatedAt)
				listed.set(session.sessionId, session);
		}
		cursor = page.result.nextCursor;
	} while (cursor !== undefined);

	// Same-format ISO 8601 strings order chronologically; the sort is stable.
	return [...listed.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
