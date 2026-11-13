import { z } from "zod";
import { once } from "./once";
import { COLORS, type JsonValue } from "./types";

/** The versioned semantic renderer of one piece of work's row; see `ActivityData`. */
export const ACTIVITY_RENDERER = "uir.activity.v1" as const;

/**
 * Where a piece of work stands, as an activity row shows it. `stopped` ended because someone
 * stopped it, which is no failure; `lost` ended with no known outcome.
 */
export const ACTIVITY_STATES = [
	"working",
	"queued",
	"waiting",
	"done",
	"stopped",
	"failed",
	"lost",
] as const;

export type ActivityState = (typeof ACTIVITY_STATES)[number];

const activityData = once(() =>
	z.object({
		state: z.enum(ACTIVITY_STATES),
		/** Who or what does the work, such as an agent's role or a call's tool: the row's lead. */
		name: z.string().min(1),
		/** The lead's own colour, such as an agent role's; absent, the state colours it. */
		color: z.enum(COLORS).optional(),
		/** What the work is about: a task, a command. */
		label: z.string().optional(),
		/** What the work is doing or why it stands as it does (`killed`), without any time. */
		status: z.string().optional(),
		/** Where the work runs, when that is not the host. */
		target: z.string().optional(),
		/**
		 * The call the row stands for, so a client that holds the call can draw its own row for it.
		 * The other fields still carry the whole meaning for one that does not.
		 */
		call: z.object({ id: z.string().min(1), ownerSessionId: z.string().optional() }).optional(),
		/** ISO time the work started; a row ticks from it while the work is working or waiting. */
		since: z.iso.datetime().optional(),
	}),
);

/**
 * The data of `uir.activity.v1`: one piece of work (a call, an agent) as a row, in the vocabulary
 * a client already draws its own activity in. A list of them is an activity list: the list keeps
 * selection, search, windowing and trailing columns (times), the row keeps the meaning.
 */
export type ActivityData = z.output<ReturnType<typeof activityData>>;

/**
 * `data` as the semantic node's JSON, validated: a publisher's mistake throws where it was made
 * instead of reaching a client that would show the fallback for it.
 */
export function activityJson(data: ActivityData): JsonValue {
	// The round trip drops `undefined` fields, which JSON has no value for.
	return JSON.parse(JSON.stringify(activityData().parse(data)));
}

/** The activity a semantic node carries, typed, or `undefined` for any other or invalid node. */
export function decodeActivity(node: unknown): ActivityData | undefined {
	if (typeof node !== "object" || node === null) return undefined;
	if (!("kind" in node) || node.kind !== "semantic") return undefined;
	if (!("renderer" in node) || node.renderer !== ACTIVITY_RENDERER) return undefined;
	if (!("data" in node)) return undefined;

	const parsed = activityData().safeParse(node.data);
	return parsed.success ? parsed.data : undefined;
}
