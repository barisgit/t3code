import { MediaReadError } from "@repo/session-model";
import { RemoteError, type Response } from "../frames";
import { untilAborted } from "./abort";
import type { Caller, Frame } from "./dispatch";

/** `media.read`: a reachable Session's media as base64; a refusal crosses as its reason's code. */
export const mediaFrames = {
	async *"media.read"({ id, args: [query] }: Frame<"media.read">, at: Caller) {
		if (typeof query?.session !== "string" || typeof query.ref !== "string")
			throw new RemoteError("invalid", "A media read names a Session and a `ref`.");
		if (!(await at.reach(query.session))) {
			yield {
				id,
				error: { code: "unauthorized", message: `Not permitted: ${query.session}.` },
			} satisfies Response;
			return;
		}
		const { session, ref } = query;
		try {
			const bytes = await untilAborted(at.backend.media.read({ session, ref }), at.signal);
			yield { id, value: Buffer.from(bytes).toString("base64") } satisfies Response;
		} catch (error) {
			if (!(error instanceof MediaReadError)) throw error;
			yield { id, error: { code: error.reason, message: error.message } } satisfies Response;
		}
	},
};
