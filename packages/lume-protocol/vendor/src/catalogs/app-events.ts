import type { ProtocolValue } from "../primitives/values";
import type { SessionDescriptor } from "../session/session";
import { isAppEvent, isUnknownAppEvent, taggedUnknownEvent } from "../wire/event-validation";

export type SubscriptionId = string;
export type AppStreamId = string;
export type AppEventCursor = string;

/** Host-computed defaults for the next Session, not a live Session's config. */
export interface NextSessionState {
	readonly model?: string;
	readonly role?: string;
	readonly signInTarget?: string;
	readonly anyModelUsable: boolean;
}

/** Sessions host-wide whose turn waits for an unreachable model endpoint; absent when none. */
export interface OfflineWaitState {
	readonly sessions: number;
}

/** App-wide presentation state; updates replace the whole value. */
export interface AppState {
	/** Host-resolved native image presentation preference; absence leaves the frontend default. */
	readonly imagePreviews?: boolean;
	readonly nextSession?: NextSessionState;
	readonly offlineWaits?: OfflineWaitState;
}

/**
 * Whose a field of {@link AppState} is. A client holds several connections to one host (its home
 * and one per Session route), each with a launch of its own declared from the same document, so
 * the same field can differ between them.
 *
 * - `client`: derived from the client's launch settings, so the value any of its connections
 *   publishes is the client's.
 * - `connection`: derived from the connection's own scope or worker (the Session a route is on,
 *   the waits of the worker serving it), so only the home connection's value describes the client.
 *
 * Classifying a new field is required to compile.
 */
const APP_STATE_OWNERS = {
	imagePreviews: "client",
	nextSession: "connection",
	offlineWaits: "connection",
} as const satisfies Record<keyof AppState, "client" | "connection">;

/** The {@link AppState} fields that any of a client's connections may change for the whole client. */
export const CLIENT_APP_STATE_KEYS: readonly (keyof AppState)[] = (
	Object.keys(APP_STATE_OWNERS) as (keyof AppState)[]
).filter((key) => APP_STATE_OWNERS[key] === "client");

/**
 * App-scoped events. Session catalog events: `session_created` announces a durable
 * session created, branched, or first admitted through the serving App
 * instance; `session_updated` announces a durable descriptor change. Both
 * carry the latest durable descriptor and never session-local activity.
 */
export type AppEvent =
	| { readonly type: "session_created"; readonly session: SessionDescriptor }
	| { readonly type: "session_updated"; readonly session: SessionDescriptor }
	| { readonly type: "app_state_updated"; readonly state: AppState }
	| {
			readonly type: "notice";
			readonly sessionId?: string;
			/** The extension that raised the notice; absent for notices the host raises itself. */
			readonly extensionId?: string;
			readonly level: "info" | "warning" | "error";
			readonly message: string;
	  };

/** Transient host notice; not part of a subscription snapshot. */
export type AppNotice = Extract<AppEvent, { readonly type: "notice" }>;

/** A known app event name; the generated `APP_EVENT_TYPES` lists every one at runtime. */
export type AppEventType = AppEvent["type"];

export interface UnknownAppEvent {
	readonly type: "unknown";
	readonly originalType: string;
	readonly payload?: ProtocolValue;
}

export type ObservedAppEvent = AppEvent | UnknownAppEvent;

/**
 * Boundary normalization: map a decoded wire event of a possibly newer vocabulary onto the observed
 * union, by the rules of `normalizeSessionEvent`.
 */
export function normalizeAppEvent(raw: { readonly type: string }): ObservedAppEvent {
	if (isAppEvent(raw) || isUnknownAppEvent(raw)) return raw;
	return taggedUnknownEvent(raw);
}

/** Narrow a possibly newer app event before switching on the stable payload union. */
export function isKnownAppEvent(event: ObservedAppEvent): event is AppEvent {
	return event.type !== "unknown";
}

export interface AppEventEnvelope<TEvent extends { readonly type: string } = ObservedAppEvent> {
	readonly appStreamId: AppStreamId;
	readonly sequence: number;
	readonly timestamp: string;
	readonly event: TEvent;
}

export interface AppResetRequiredResult {
	readonly type: "reset_required";
	readonly reason: "stream_changed" | "cursor_expired";
}

/** Completion data after an app catalog observation ends. */
export type AppObserveResult =
	| { readonly type: "unsubscribed" }
	| { readonly type: "closed" }
	| AppResetRequiredResult;

export interface AppSubscribeResult {
	readonly state?: AppState;
	readonly subscriptionId: SubscriptionId;
	readonly sessions: {
		readonly items: readonly SessionDescriptor[];
		readonly nextCursor?: string;
	};
	/**
	 * The executor-origin Sessions the host holds loaded when it answers, which no catalog page
	 * lists: the children whose work a client shows before any event about them arrives. Membership
	 * is being loaded, not being unfinished: a finished child the host still holds is listed, and
	 * one it has released is not. Absent when none are loaded.
	 */
	readonly executorSessions?: readonly SessionDescriptor[];
	readonly cursor: AppEventCursor;
	readonly sessionScope?: "flat" | "roots";
}

export interface AppUnsubscribeResult {
	readonly unsubscribed: true;
}
