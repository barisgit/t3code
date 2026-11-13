import type { JsonValue } from "./primitives/json";
import type { UiWindowHeader } from "./primitives/window-header";

export const UI_CAPABILITIES = ["ui.surfaces", "ui.dialogs", "ui.completions"] as const;
export const RESERVED_UI_CAPABILITIES = ["ui.channels"] as const;

export type UiCapability = (typeof UI_CAPABILITIES)[number];
export type ReservedUiCapability = (typeof RESERVED_UI_CAPABILITIES)[number];

/**
 * Where a surface draws. `notice` is a standing notice, such as servers that failed to connect:
 * a client says how many there are where they are always seen and shows each one where the user
 * looks for detail, by its `order` among the `sidebar` surfaces, so an owner places a notice next
 * to its own section.
 */
export type UiSurfaceArea =
	| "above_input"
	| "below_input"
	| "status"
	| "overlay"
	| "composer_top"
	| "composer_bottom"
	| "sidebar"
	| "notice";
export type UiSurfaceAlignment = "start" | "end";
export type UiOverlayTransition = "opened" | "closed" | "dismissed";

export interface UiSurfaceState {
	readonly ext: string;
	readonly key: string;
	readonly area: UiSurfaceArea;
	readonly alignment?: UiSurfaceAlignment;
	readonly order: number;
	readonly revision: number;
	readonly view: JsonValue;
	/**
	 * The title breadcrumb and aside a client draws on the surface's header line; absent when the
	 * revision has none. Every overlay is fullscreen, so no size is published.
	 */
	readonly header?: UiWindowHeader;
	/**
	 * Bare command name (no slash or arguments) a client may run when the user clicks the
	 * surface where it draws as one item, such as a composer context item.
	 */
	readonly command?: string;
	/**
	 * Opaque, the same across updates of one surface and new when the owner publishes the key
	 * again after it was closed. `ui.action` and overlay reports name it, so a delayed report
	 * about a closed surface cannot reach its reopened successor.
	 */
	readonly instance: string;
}

export interface PendingUiInteraction {
	readonly requestId: string;
	readonly ext: string;
	/** What the dialog is about; clients show `ext` when it is absent. */
	readonly header?: UiWindowHeader;
	readonly view: JsonValue;
	readonly expiresAt: string;
}

export type UiInteractionOutcome =
	| { readonly outcome: "answered"; readonly value: JsonValue }
	| { readonly outcome: "timeout"; readonly value?: JsonValue }
	| { readonly outcome: "no_client"; readonly value?: JsonValue }
	| { readonly outcome: "dismissed"; readonly value?: JsonValue };

export type UiRespondResult =
	| { readonly type: "resolved"; readonly outcome: UiInteractionOutcome }
	| { readonly type: "already_resolved"; readonly outcome: UiInteractionOutcome }
	| { readonly type: "not_found" };

/** The longest `draft` of a Session target, in UTF-8 bytes. */
export const SESSION_TARGET_DRAFT_MAX_BYTES = 1_048_576;

/**
 * A Session an extension asks the invoking client to switch to. `draft` is composer text the
 * client puts in its prompt once that attachment succeeds, while the navigation it belongs to is
 * still current; at most 1,048,576 UTF-8 bytes (`SESSION_TARGET_DRAFT_MAX_BYTES`).
 */
export interface UiSessionTarget {
	readonly sessionId: string;
	readonly draft?: string;
}

/** The longest Session id of a Session or item target, in UTF-8 bytes. */
const SESSION_TARGET_ID_MAX_BYTES = 256;

/** Whether `value` is a non-blank string of at most `maxBytes` UTF-8 bytes. */
function isBoundedId(value: unknown, maxBytes: number): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		new TextEncoder().encode(value).length <= maxBytes
	);
}

/**
 * A fresh copy of exactly `{ sessionId, draft? }`, or `undefined` when `value` is anything else:
 * a non-blank id of at most `SESSION_TARGET_ID_MAX_BYTES` and, when present, a string draft of at
 * most `SESSION_TARGET_DRAFT_MAX_BYTES`. Each field is read once, so the values checked are the
 * values the copy carries, and a producer keeps no reference into what a client receives.
 */
export function copySessionTarget(value: unknown): UiSessionTarget | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	if (Object.keys(value).some((key) => key !== "sessionId" && key !== "draft")) return undefined;

	const { sessionId, draft }: { sessionId?: unknown; draft?: unknown } = value;
	if (!isBoundedId(sessionId, SESSION_TARGET_ID_MAX_BYTES)) return undefined;

	if (draft === undefined) return { sessionId };
	if (typeof draft !== "string") return undefined;
	return new TextEncoder().encode(draft).length <= SESSION_TARGET_DRAFT_MAX_BYTES
		? { sessionId, draft }
		: undefined;
}

/**
 * An open item an extension asks the invoking client to present. The client reads and answers it
 * through the item operations, in its own Session, without attaching that Session.
 */
export interface UiItemTarget {
	readonly sessionId: string;
	readonly itemId: string;
}

/** The longest item id of an item target, in UTF-8 bytes. */
const ITEM_TARGET_ITEM_ID_MAX_BYTES = 64;

/**
 * A fresh copy of exactly `{ sessionId, itemId }`, or `undefined` when `value` is anything else: a
 * non-blank Session id of at most 256 UTF-8 bytes and a non-blank item id of at most
 * `ITEM_TARGET_ITEM_ID_MAX_BYTES`. Each field is read once, so the values checked are the values
 * the copy carries.
 */
export function copyItemTarget(value: unknown): UiItemTarget | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	if (Object.keys(value).some((key) => key !== "sessionId" && key !== "itemId")) return undefined;

	const { sessionId, itemId }: { sessionId?: unknown; itemId?: unknown } = value;
	if (!isBoundedId(sessionId, SESSION_TARGET_ID_MAX_BYTES)) return undefined;
	if (!isBoundedId(itemId, ITEM_TARGET_ITEM_ID_MAX_BYTES)) return undefined;
	return { sessionId, itemId };
}

export type UiActionResult =
	| {
			readonly type: "delivered";
			readonly revision: number;
			readonly sessionTarget?: UiSessionTarget;
			readonly itemTarget?: UiItemTarget;
	  }
	| { readonly type: "unavailable" }
	| {
			readonly type: "stale_revision";
			readonly requestedRevision: number;
			readonly currentRevision: number;
	  };

export interface UiOverlayResult {
	readonly accepted: true;
}

/**
 * One composer completion row. Accepting it replaces the token, trigger included, with `value`;
 * `label` (shown instead of `value`) and `description` only describe it.
 */
export interface CompletionItem {
	readonly value: string;
	readonly label?: string;
	readonly description?: string;
}

/** `cancelled` when a newer completion or a cancel of the same attachment ended this one. */
export type CompletionResult =
	| { readonly type: "items"; readonly items: readonly CompletionItem[] }
	| { readonly type: "cancelled" };

/** `cancelled` is true when the cancel ended a running completion. */
export interface CompletionCancelResult {
	readonly cancelled: boolean;
}

/**
 * Bounds of composer completion: rows per answer, `query` characters per request, and characters
 * of an item's `value` and of its `label` or `description`.
 */
export const COMPLETION_LIMITS = Object.freeze({ items: 100, query: 256, value: 1024, text: 200 });

/** Triggers the host's own completions own: `/` commands and `@` file references. */
export const RESERVED_COMPLETION_TRIGGERS: readonly string[] = Object.freeze(["/", "@"]);

const TRIGGER_CHARACTER = /^[\p{P}\p{S}]$/u;
// Line breaks and control characters would break a single-line row or reach a terminal raw.
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** One Unicode punctuation or symbol character that no built-in completion reserves. */
export function isCompletionTrigger(value: unknown): value is string {
	return (
		typeof value === "string" &&
		TRIGGER_CHARACTER.test(value) &&
		!RESERVED_COMPLETION_TRIGGERS.includes(value)
	);
}

/**
 * A row within {@link COMPLETION_LIMITS} whose fields are single-line printable text; only
 * `value` must be nonempty.
 */
export function isCompletionItem(value: unknown): value is CompletionItem {
	if (typeof value !== "object" || value === null) return false;
	const { value: text, label, description } = value as Record<string, unknown>;
	return (
		typeof text === "string" &&
		text.length > 0 &&
		printable(text, COMPLETION_LIMITS.value) &&
		(label === undefined || printable(label, COMPLETION_LIMITS.text)) &&
		(description === undefined || printable(description, COMPLETION_LIMITS.text))
	);
}

/** A string of at most `limit` characters, possibly empty, with no line break or control character. */
function printable(value: unknown, limit: number): boolean {
	return typeof value === "string" && value.length <= limit && !UNPRINTABLE.test(value);
}
