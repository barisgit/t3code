import { COMMAND_IDENTIFIER_MAX_LENGTH } from "../catalogs/commands";

/** Inert invocation metadata, independent of discovery and read authority. */
export interface SkillReference {
	readonly version: 1;
	readonly name: string;
	readonly path: string;
	readonly args?: string;
}

/**
 * The longest skill name. Discovery refuses a longer one, and a reference carries nothing longer,
 * because the name becomes a command name and cannot outgrow the command identifier limit. Names
 * are ASCII, so characters and bytes agree.
 */
export const SKILL_NAME_MAX_LENGTH = COMMAND_IDENTIFIER_MAX_LENGTH;
export const SKILL_REFERENCE_PATH_MAX_BYTES = 4096;
export const SKILL_REFERENCE_ARGS_MAX_BYTES = 16384;

/** Validate the wire shape without resolving or reading its locator. */
export function isSkillReference(value: unknown): value is SkillReference {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const ref = value as Record<string, unknown>;
	const bounded = (text: unknown, max: number): text is string =>
		typeof text === "string" && new TextEncoder().encode(text).byteLength <= max;
	return (
		Object.keys(ref).every((key) => ["version", "name", "path", "args"].includes(key)) &&
		ref.version === 1 &&
		bounded(ref.name, SKILL_NAME_MAX_LENGTH) &&
		ref.name.length > 0 &&
		bounded(ref.path, SKILL_REFERENCE_PATH_MAX_BYTES) &&
		!ref.path.includes("\u0000") &&
		/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(ref.path) &&
		/[\\/]SKILL\.md$/.test(ref.path) &&
		(ref.args === undefined || bounded(ref.args, SKILL_REFERENCE_ARGS_MAX_BYTES))
	);
}
