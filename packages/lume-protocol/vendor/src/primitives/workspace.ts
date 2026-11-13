export type WorkspaceRef = string;
export type TrustDecision = "allow" | "deny" | "unset";
export type TrustScope = "session" | "persisted";

export interface WorkspaceDescriptor {
	readonly ref: WorkspaceRef;
	readonly displayName: string;
	readonly displayPath?: string;
}

export interface TrustStatus {
	readonly decision: TrustDecision;
	readonly scope?: TrustScope;
	readonly sourceRef?: WorkspaceRef;
}

export interface TrustRequiredResult {
	readonly type: "trust_required";
	readonly workspace: WorkspaceDescriptor;
	readonly trust: TrustStatus;
}

/** `workspace.complete` returns this many entries when the client gives no `limit`. */
export const WORKSPACE_COMPLETE_DEFAULT_LIMIT = 50;

/** The App caps a larger `limit` to this many entries. */
export const WORKSPACE_COMPLETE_MAX_LIMIT = 200;

/**
 * `path` lists one directory: the query's text up to its last `/` names the directory
 * (relative to the workspace unless absolute or `~/`), the rest is a case-sensitive name prefix.
 * `fuzzy` searches files inside the workspace whose relative path holds the query's characters
 * in order, case-insensitively, skipping `.git` and `.gitignore` exclusions.
 */
export type WorkspaceCompletionKind = "path" | "fuzzy";

export interface WorkspaceCompleteInput {
	readonly workspace: WorkspaceRef;
	readonly kind: WorkspaceCompletionKind;
	readonly query: string;
	readonly limit?: number;
}

/**
 * A path ready to insert: for `path`, the query's directory text followed by the child's name;
 * for `fuzzy`, the workspace-relative file path. A directory's path ends with `/`.
 */
export interface WorkspaceCompletionEntry {
	readonly path: string;
	readonly directory: boolean;
}

/** Names only, never file contents. `truncated`: more matched, or a traversal bound was hit. */
export interface WorkspaceCompleteResult {
	readonly entries: readonly WorkspaceCompletionEntry[];
	readonly truncated: boolean;
}
