import { type Json, type Message, messageSchema, type Schema, type TurnResult } from "@repo/data";
import type {
	AgentOpen,
	AgentPrompt,
	Client,
	HarnessOpen,
	Scope,
	Session,
} from "@repo/session-model";
import type { Role } from "./roles";

/**
 * A prompt to a host's agent Session: besides `model`, `agent` (an agent harness the host knows or
 * a role, one namespace) or `preset` (without `agent`, its root), under the rule of `model`: from
 * the turn this prompt opens, or from the next one when it is sent as a steer.
 */
export interface HostPrompt extends AgentPrompt {
	/** Facts the host frames before a user prompt, not a selection switch. */
	readonly context?: string;
	readonly agent?: string;
	readonly preset?: string;
}
export type HostInput = string | Message | HostPrompt;
export type HostSession = Session<HostInput, TurnResult>;

const SWITCHES: readonly string[] = ["model", "agent", "preset"];

/**
 * The input every agent Session a host opens takes: text, a message, or a prompt with optional
 * context text and `model`, `agent` and `preset` switches. Any other field is refused at send.
 */
export const hostInput: Schema<HostInput> = {
	"~standard": {
		version: 1,
		vendor: "@repo/host-model",
		validate: async (value) => {
			if (typeof value === "string") return { value };
			if (typeof value !== "object" || value === null || Array.isArray(value))
				return refused("The input is not text, a message or a prompt.");
			if (!("prompt" in value)) return await messageSchema["~standard"].validate(value);
			const fields: { readonly [field: string]: unknown } = value;
			for (const [field, given] of Object.entries(fields)) {
				if (field === "prompt") continue;
				if (field === "context") {
					if (typeof given !== "string") return refused("A prompt's context must be text.");
					continue;
				}
				if (!SWITCHES.includes(field)) return refused(`A host prompt has no switch \`${field}\`.`);
				if (given !== undefined && typeof given !== "string")
					return refused(`A prompt's \`${field}\` is a name.`);
			}
			if (typeof fields.prompt !== "string") {
				const checked = await messageSchema["~standard"].validate(fields.prompt);
				if (checked.issues) return checked;
				if (fields.context !== undefined && checked.value.role !== "user")
					return refused("Only a user message takes prompt context.");
			}
			// Checked field by field above: a prompt of text or a message, optional context and string switches.
			return { value: value as HostPrompt };
		},
	},
};

function refused(message: string): { readonly issues: readonly { readonly message: string }[] } {
	return { issues: [{ message }] };
}

/**
 * A host's agent start: an agent harness or a role, a preset whose selection the roles take, or
 * both; with a preset and no agent, the preset's root, and with neither, the program's preset's root
 * or the host's first role a person starts. A role marked `primary` is refused as a child, one marked
 * `subagent` without a parent.
 */
export type HostOpen = AgentOpen;

/** A listed role, and whether this host can start it: false when it was given no `fromRole`. */
export type ListedRole = Role & { readonly startable: boolean };

/** The scope each client operation a host adds to `Client`'s needs. */
export const hostOperationScopes = {
	"roles.list": "sessions.read",
} as const satisfies {
	readonly [op: string]: Scope;
};
export type HostOp = keyof typeof hostOperationScopes;

/**
 * `Client` as a host gives it in its own process, to a program and to an extension; a client over
 * the wire has its own type. A role is started like any agent,
 * `sessions.open({ agent: "reviewer" })`, and a preset by `{ preset }`.
 */
export interface HostClient extends Client {
	readonly sessions: Client["sessions"] & {
		open(options: HostOpen): Promise<HostSession>;
		open(options: HarnessOpen): Promise<Session<Json, Json>>;
		/**
		 * An existing Session as `get` gives it, under the same scopes, for a read no person makes:
		 * the handle neither puts off the Session's release nor keeps another client's
		 * `close({ stop: true })` from stopping its work, nor stops that work at its own close.
		 */
		observe(id: string): Promise<Session<Json, Json>>;
	};
	/** The roles a person may start, the default first; hidden and child-only ones are left out. */
	readonly roles: { list(): Promise<readonly ListedRole[]> };
}
