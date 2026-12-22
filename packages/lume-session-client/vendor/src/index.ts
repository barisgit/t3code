// The Session API from another process: a `Client` over a framed connection, data only, and the
// client core over any `Client`: a Session's events folded into a watched view, and the Sessions a
// query matches as rows or family trees, kept current across reconnects. It loads the wire, the
// data, fold and transcript packages, and no model, loop, kernel, store or server.

export type {
	AccountsClient,
	ActionRun,
	Client,
	HostDataChange,
	HostDataClient,
	HostDataList,
	HostDataPage,
	HostDataWatch,
	SettingsClient,
} from "@repo/session-model";
export { LaggedError, RunHeld } from "@repo/session-model";
export type { CatalogQuery, CatalogReads, CatalogWatch } from "./catalog";
export { listable } from "./catalog";
export {
	type CatalogChange,
	type CatalogFold,
	type FamilyDisplayNode,
	type FamilyNode,
	type SessionFamily,
	type SessionRows,
	sessionFamily,
	sessionRows,
} from "./catalog-folds";
export { type ConnectedClient, connect } from "./connect";
export { type ClientLimits, DEFAULT_CLIENT_LIMITS } from "./limits";
export {
	type CatalogEvent,
	type CatalogState,
	catalogMachine,
	type FeedEvent,
	type FeedState,
	feedMachine,
	type LinkEvent,
	type LinkFailure,
	type LinkState,
	linkMachine,
} from "./machines";
export {
	type ClientOptions,
	createClient,
	type ReconnectingClient,
	type SessionScope,
	type SessionsScope,
} from "./reconnect";
export { ConnectError } from "./request";
export type { Clock } from "./retry";
export {
	completeTranscript,
	type TranscriptBoundary,
	TranscriptPages,
} from "./transcript-pages";
export {
	type ResumableWatch,
	type SessionFold,
	type SessionWatch,
	type SessionWatchOptions,
	type WatchedSession,
	watchSession,
} from "./watch-session";
