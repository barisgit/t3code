import type { Json, JsonObject } from "@repo/data";
import type { SessionInfo } from "@repo/session-model";

/**
 * The id of the role a Session's meta records: the host writes `meta.role` as
 * `{ version, role: { id }, owners }`. Every reader of a child's role name goes through here, so
 * a change of that record has one place to follow.
 */
export function recordedRoleId(meta: Json | undefined): string | undefined {
	const record = objectOf(meta)?.role;
	const id = objectOf(objectOf(record)?.role)?.id;
	return typeof id === "string" ? id : undefined;
}

/** The label the agent's start gave, as the host records it in the child's meta. */
export function agentLabel(row: Pick<SessionInfo, "meta">): string | undefined {
	const label = objectOf(row.meta)?.label;
	return typeof label === "string" && label !== "" ? label : undefined;
}

/**
 * What a client calls an agent: the label its start gave, else its role, as the host records them
 * in the child's meta; else its title, else its id.
 */
export function agentName(row: Pick<SessionInfo, "id" | "meta" | "title">): string {
	const label = agentLabel(row);
	if (label !== undefined) return label;
	const role = recordedRoleId(row.meta);
	if (role !== undefined && role !== "") return role;
	return row.title ?? row.id;
}

function objectOf(value: Json | undefined): JsonObject | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as JsonObject;
}
