import type { Json, JsonObject } from "@repo/data";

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

function objectOf(value: Json | undefined): JsonObject | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as JsonObject;
}
