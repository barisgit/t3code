import type { LeaveIntent } from "../operations/session-control";
import type { JsonValue } from "../primitives/json";
import type { UiWindowHeader } from "../primitives/window-header";
import type { WorkspaceRef } from "../primitives/workspace";
import type { TextColor } from "../session/tool-activity";
import type { UiSessionTarget } from "../ui";

export type CommandId = string;
export type CommandRevision = string;
export type CommandCatalogRevision = string;
export type CommandCatalogCursor = string;
export type CommandSubscriptionId = string;

export type CommandSourceKind = "product" | "host" | "extension";

export interface CommandSourceDescriptor {
	readonly kind: CommandSourceKind;
	readonly id: string;
	readonly version?: string;
}

export type CommandScope = "global" | "workspace" | "session";

export interface CommandScopeContext {
	readonly workspace?: WorkspaceRef;
	readonly attachmentId?: string;
}

/**
 * The most characters a command name, alias, source id or source version may have. A skill is
 * registered as a command under its name, so its own limit is this one.
 */
export const COMMAND_IDENTIFIER_MAX_LENGTH = 128;

/** `model` is a `provider/model[:thinking]` string whose completions the host supplies. */
export const COMMAND_VALUE_KINDS = [
	"string",
	"number",
	"boolean",
	"enum",
	"text",
	"model",
] as const;
export type CommandValueKind = (typeof COMMAND_VALUE_KINDS)[number];

export interface CommandChoice {
	readonly value: string;
	readonly label?: string;
	readonly description?: string;
}

interface CommandArgumentBase {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	/** The value used when the argument is absent, for display; the handler applies it. */
	readonly default?: JsonValue;
	/** `text` consumes the trimmed literal tail (at most 16,384 UTF-8 bytes); sole, non-repeatable positional only. */
	readonly valueKind: CommandValueKind;
	readonly required?: boolean;
	readonly repeatable?: boolean;
	readonly choices?: readonly CommandChoice[];
	readonly dynamicCompletion?: boolean;
}

export interface CommandPositionalArgument extends CommandArgumentBase {
	readonly kind: "positional";
}

export interface CommandOptionArgument extends CommandArgumentBase {
	readonly kind: "option";
	/** Portable long option name without the leading `--`. */
	readonly name: string;
	/** Optional one-character short option without the leading `-`. */
	readonly short?: string;
	/**
	 * The option may appear without a value. It then takes the next token as its value only when
	 * that token does not start with `-` and, for an option with choices, is one of them.
	 */
	readonly bare?: boolean;
}

export type CommandArgument = CommandPositionalArgument | CommandOptionArgument;

/**
 * The codes an unavailable command may report, keyed by wire code. Adding a code is one edit
 * here: `CommandAvailability`, `CommandUnavailableCode` and `isCommandUnavailableCode` follow.
 */
export const COMMAND_UNAVAILABLE_CODES = {
	scope_missing: true,
	workspace_untrusted: true,
	grant_missing: true,
	authentication_required: true,
	dependency_unavailable: true,
	busy: true,
	unsupported: true,
} as const satisfies Readonly<Record<string, true>>;

/**
 * Why a command is unavailable. `CommandAvailability` spells the key type inline rather than
 * naming this alias: the schema generator turns every named alias into its own definition, and
 * the checked-in wire schemas inline the enum.
 */
export type CommandUnavailableCode = keyof typeof COMMAND_UNAVAILABLE_CODES;

/** Own keys only, so inherited names such as `toString` are not codes. */
export function isCommandUnavailableCode(value: unknown): value is CommandUnavailableCode {
	return typeof value === "string" && Object.hasOwn(COMMAND_UNAVAILABLE_CODES, value);
}

export type CommandAvailability =
	| { readonly type: "available" }
	| {
			readonly type: "unavailable";
			readonly code: keyof typeof COMMAND_UNAVAILABLE_CODES;
			readonly message: string;
			readonly retryable?: boolean;
	  };

/** Initial dialog ownership only; returned command interactions retain their usual handling. */
export type CommandPresentation = "non-modal";

export interface CommandDescriptor {
	readonly id: CommandId;
	readonly localName: string;
	/** Visible names that run the command: always the canonical `id`, plus each admitted short name. */
	readonly invocationNames: readonly string[];
	readonly hiddenInvocationNames?: readonly string[];
	readonly title: string;
	readonly description?: string;
	readonly category?: string;
	/** Release the originating palette/picker before invocation; omission keeps modal ownership. */
	readonly presentation?: CommandPresentation;
	readonly source: CommandSourceDescriptor;
	readonly scope: CommandScope;
	readonly requiredGrants: readonly string[];
	readonly availability: CommandAvailability;
	readonly arguments: readonly CommandArgument[];
	/**
	 * Whether `command.complete` can answer beyond the declared choices: an argument marked
	 * `dynamicCompletion`, or a `model` argument whose candidates the host supplies.
	 */
	readonly hasDynamicCompletion: boolean;
	readonly commandRevision: CommandRevision;
}

export interface CommandCatalogSnapshot {
	readonly catalogRevision: CommandCatalogRevision;
	readonly commands: readonly CommandDescriptor[];
}

export interface CommandSubscribeResult {
	readonly subscriptionId: CommandSubscriptionId;
	readonly snapshot: CommandCatalogSnapshot;
	readonly cursor: CommandCatalogCursor;
}

export interface CommandSubscribeInput {
	readonly scope: CommandScopeContext;
}

export interface CommandObserveInput {
	readonly subscriptionId: CommandSubscriptionId;
	readonly cursor: CommandCatalogCursor;
}

export interface CommandUnsubscribeInput {
	readonly subscriptionId: CommandSubscriptionId;
}

export interface CommandUnsubscribeResult {
	readonly unsubscribed: true;
}

export interface CommandCatalogDelta {
	readonly type: "delta";
	readonly fromRevision: CommandCatalogRevision;
	readonly toRevision: CommandCatalogRevision;
	readonly upserted: readonly CommandDescriptor[];
	readonly removed: readonly CommandId[];
	readonly cursor: CommandCatalogCursor;
}

export type CommandObserveResult =
	| { readonly type: "unsubscribed" }
	| { readonly type: "closed" }
	| {
			readonly type: "reset_required";
			readonly reason: "stream_changed" | "cursor_expired" | "scope_changed";
			readonly catalogRevision: CommandCatalogRevision;
	  };

export interface CommandCompletionSuggestion {
	readonly value: string;
	readonly label?: string;
	readonly description?: string;
	readonly availability?: CommandAvailability;
	/**
	 * Presentation section label. Frontends render contiguous suggestions with an
	 * equal group under one header and preserve server order; it carries no
	 * semantic authority.
	 */
	readonly group?: string;
	/** Marks the value currently in effect (for example the current model). */
	readonly current?: boolean;
	/**
	 * Complete slash invocation (for example `/login provider`) that a frontend
	 * submits through ordinary catalog resolution instead of invoking the
	 * completed command with `value`. Completion itself executes nothing; the
	 * registry validates the invocation when it is submitted.
	 */
	readonly invocation?: string;
	/**
	 * Short discriminator a frontend shows in an aligned column after the label (for
	 * example `alias` or a snapshot date such as `2025-10-01`). Presentation only.
	 */
	readonly tag?: string;
	/**
	 * Compact trailing column (for example the provider of a model in a flat search).
	 * Presentation only.
	 */
	readonly aside?: string;
	/** Colour of the label, telling items apart (for example a role's colour). Presentation only. */
	readonly color?: TextColor;
	/** Colour of the tag, for a status word it carries (for example `limited`). Presentation only. */
	readonly tagColor?: TextColor;
	/** Colour of the aside, for a status word it carries (for example `sign in again`). */
	readonly asideColor?: TextColor;
	/**
	 * A selectable row drawn as a section heading (for example a provider whose models follow it).
	 * It has no tag column; its aside is right-aligned and may use the row's width. Presentation
	 * only.
	 */
	readonly heading?: boolean;
	/** Indents the row one level, beneath the heading row before it. Presentation only. */
	readonly inset?: boolean;
	/**
	 * Short lowercase verb the key hints show for Enter while this row is selected (for example
	 * `accounts`); frontends use their default verb when absent. Presentation only.
	 */
	readonly verb?: string;
	/**
	 * `false` marks a row that a reset does not apply to (for example a group, or a value the
	 * environment supplies) in a step whose field offers reset: frontends offer no reset key while
	 * it is selected. Absent, the field's own `reset` decides. Presentation only: the command still
	 * validates every reset it receives.
	 */
	readonly resettable?: false;
	/**
	 * Shown once, below the list, while this suggestion is selected (for example the
	 * full model reference that the row's label abbreviates). Presentation only.
	 */
	readonly note?: string;
	/**
	 * Secondary row action (for example toggling a favorite). A frontend offers it on
	 * the selected row without closing its picker, submits `invocation` through
	 * ordinary catalog resolution exactly like typed text, and then re-requests
	 * completion for the same query. Completion itself executes nothing.
	 */
	readonly action?: CommandCompletionAction;
}

export interface CommandCompletionAction {
	/** Short lowercase verb for key hints, for example `favorite`. */
	readonly label: string;
	/** Complete slash invocation, validated by the registry when submitted. */
	readonly invocation: string;
}

export interface CommandReplacementRange {
	readonly start: number;
	readonly end: number;
}

/** One way to list a command's suggestions, such as the Sessions of one workspace or of all. */
export interface CommandCompletionMode {
	/** Sent back as `CommandCompleteInput.mode` to ask for this listing. */
	readonly id: string;
	/** Short text a frontend shows for the mode, for example `All workspaces`. */
	readonly label: string;
}

/**
 * The listings a command offers for the same query, and the one this completion shows. A frontend
 * that can cycle them (the TUI picker does with Tab) re-requests completion with the next choice's
 * id as `mode`, keeping the query. Presentation only: the host decides what each mode lists, and
 * the registry validates a `mode` like any other completion input.
 */
export interface CommandCompletionModes {
	/** The id of the choice this completion lists. */
	readonly selected: string;
	/** Two or more choices, in the order a frontend cycles them. */
	readonly choices: readonly CommandCompletionMode[];
}

export interface CommandCompletion {
	readonly suggestions: readonly CommandCompletionSuggestion[];
	readonly replace: CommandReplacementRange;
	/** Absent when the command lists the same suggestions in one way only. */
	readonly modes?: CommandCompletionModes;
}

export type CommandErrorCode =
	| "unknown_command"
	| "stale_command"
	| "invalid_arguments"
	| "unavailable"
	| "forbidden"
	| "cancelled"
	| "handler_failed";

export interface CommandError {
	readonly code: CommandErrorCode;
	readonly message: string;
	readonly fieldErrors?: Readonly<Record<string, string>>;
	readonly catalogRevision?: CommandCatalogRevision;
	readonly retryable: boolean;
}

export type CommandCompleteResult =
	| { readonly ok: true; readonly completion: CommandCompletion }
	| { readonly ok: false; readonly error: CommandError };

export interface CommandCompleteInput {
	readonly commandId: CommandId;
	readonly commandRevision: CommandRevision;
	readonly scope: CommandScopeContext;
	readonly rawText: string;
	readonly cursor: number;
	readonly query?: string;
	/**
	 * A mode id the previous completion offered in `modes`; a command that does not know it lists
	 * its default mode.
	 */
	readonly mode?: string;
}

/**
 * Logical levels and title destinations for steps whose parent was not necessarily visited.
 * Back callbacks, never title text, reconstruct each shallower level.
 */
export interface CommandStepNavigation {
	readonly depth: number;
	readonly titleDepths: readonly number[];
}

/**
 * A needs-input step whose named text field is chosen from the command's completion rows at
 * `prefix`. `searchable: false` shows the rows as a short action list without a search entry; the
 * rows are still fetched with an empty query.
 */
export interface CommandStepSuggestions {
	readonly field: string;
	readonly prefix: string;
	readonly searchable?: false;
}

/**
 * Views a completed command may ask the invoking client to open, drawn from the client's own state:
 * `items` lists the open items of the attached Session.
 */
export const COMMAND_CLIENT_VIEWS = ["items"] as const;

export type CommandClientView = (typeof COMMAND_CLIENT_VIEWS)[number];

export type CommandInvokeOutcome =
	| {
			readonly type: "completed";
			readonly copyText?: string;
			readonly message?: string;
			readonly ui?: JsonValue;
			readonly sessionTarget?: UiSessionTarget;
			/**
			 * The invoking client leaves the host with this intent and then ends, as for a quit that
			 * carries it.
			 */
			readonly leave?: LeaveIntent;
			/** The invoking client opens this view of its own state; see {@link COMMAND_CLIENT_VIEWS}. */
			readonly show?: CommandClientView;
	  }
	| {
			readonly type: "needs_input";
			/** Search this command’s completion handler for the named text field at prefix. */
			readonly suggestions?: CommandStepSuggestions;
			/** Safe, bounded effect notice for this replacement, delivered once by the client. */
			readonly message?: string;
			readonly copyText?: string;
			readonly continuationId: string;
			readonly ui: JsonValue;
			/** Present only when the step accepts a `back` input. */
			readonly back?: true;
			/**
			 * Present only when the step accepts a `refresh` input: the host can redraw this step
			 * once, under the same `continuationId`, when its data has changed. A redraw may
			 * advertise `refresh: true` again: ask again and the host redraws when something else
			 * changes.
			 */
			readonly refresh?: true;
			readonly header?: UiWindowHeader;
			readonly navigation?: CommandStepNavigation;
	  }
	| {
			readonly type: "pending";
			readonly copyText?: string;
			readonly continuationId: string;
			readonly ui: JsonValue;
			/** Present only when the step accepts a `back` input. */
			readonly back?: true;
			readonly header?: UiWindowHeader;
			readonly navigation?: CommandStepNavigation;
	  }
	| { readonly type: "cancelled" };

export type CommandInvokeResult =
	| { readonly ok: true; readonly outcome: CommandInvokeOutcome }
	| { readonly ok: false; readonly error: CommandError };

export type CommandInvokeInput =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "continue"; readonly continuationId: string; readonly values: JsonValue }
	| { readonly type: "cancel"; readonly continuationId: string }
	/** Returns one step: retires the continuation and resumes the handler's previous step. */
	| { readonly type: "back"; readonly continuationId: string }
	/**
	 * Waits for the host to redraw a step that advertised `refresh: true` and returns the
	 * redrawn step under the same `continuationId`. A redraw that advertises `refresh: true` is
	 * answered by sending `refresh` again. A `continue`, `back` or `cancel` on the step preempts
	 * it; a failure leaves the step live as it was.
	 */
	| { readonly type: "refresh"; readonly continuationId: string };

export interface CommandInvokeRequest {
	readonly commandId: CommandId;
	readonly commandRevision: CommandRevision;
	readonly scope: CommandScopeContext;
	readonly subscriptionId?: CommandSubscriptionId;
	readonly input: CommandInvokeInput;
}
