// The host's client-facing data: role and preset entries, the names a start takes, the input and
// client a host serves, the keys it lists Sessions by, and how a host reads a record whose owner
// may be gone. Data only: a client imports it without installing the host, and nothing below the
// host names a role or a preset.

export { atWork } from "./at-work";
export {
	CHECKOUTS_VERSION,
	type Checkout,
	type Checkouts,
	checkoutsMember,
	checkoutsOf,
	type WorkspaceId,
} from "./checkouts";
export {
	type HostClient,
	type HostInput,
	type HostOp,
	type HostOpen,
	type HostPrompt,
	type HostSession,
	hostInput,
	hostOperationScopes,
	type ListedRole,
} from "./client";
export type { EntryRead, EntryRecord } from "./entries";
export { checkoutKey, queryKey, type SessionKey, sessionKeys, workspaceKey } from "./keys";
export { agentLabel, agentName, recordedRoleId } from "./role-id";
export {
	type HostName,
	type Preset,
	type PresetRole,
	presetSchema,
	type Role,
	roleSchema,
	withAddedFields,
} from "./roles";
