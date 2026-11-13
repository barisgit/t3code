import type { JsonValue } from "../primitives/json";
import type { WorkspaceRef } from "../primitives/workspace";

/** Launch refusals are host-masked data, not transport failures. */
export type LaunchRefusal =
	| {
			readonly type: "invalid_option";
			readonly option: string;
			readonly reason: string;
			readonly suggestion?: string;
	  }
	| {
			readonly type: "sign_in_required";
			readonly target: string;
			readonly status: string;
			readonly envVariable?: string;
	  };

/** Readiness for the launch the requesting connection declared with `app.launch`. */
export type EnsureSessionResult =
	| {
			readonly status: "ready";
			readonly sessionId: string;
			/** With `sessionId`, the route a client attaches the Session on. */
			readonly familyRootSessionId: string;
			readonly workspace: WorkspaceRef;
	  }
	| { readonly status: "missing_model" }
	| { readonly status: "sign_in_required"; readonly model: string; readonly target: string }
	| { readonly status: "trust_required"; readonly workspace: WorkspaceRef }
	| { readonly status: "no_session"; readonly workspace: WorkspaceRef }
	| { readonly status: "session_not_found"; readonly sessionId: string }
	| {
			readonly status: "workspace_mismatch";
			readonly sessionId: string;
			readonly expected: WorkspaceRef;
			readonly actual: WorkspaceRef;
	  };

/**
 * What the host answers a launch document with. `client` is the host's JSON-safe client
 * configuration; `outcome` is a host-defined value the client maps to its exit category, and
 * `message` is safe to show.
 */
export type AppLaunchResult =
	| { readonly type: "ready"; readonly client: JsonValue }
	| { readonly type: "refused"; readonly message: string; readonly outcome: JsonValue };
