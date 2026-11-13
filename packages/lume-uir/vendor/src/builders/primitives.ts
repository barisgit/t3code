import type {
	BadgeNode,
	CodeNode,
	ElapsedNode,
	FormField,
	FormNode,
	JsonObject,
	LogChunk,
	Node,
	OutputNode,
	ProgressSegment,
	Roles,
	TableColumn,
	TextSpan,
	TranscriptNode,
} from "../model/types";
import { Builder } from "./base";
import { type ActionInput, bindAction } from "./view";

/**
 * One run of text; `roles` set its tone, emphasis, style and color. Given spans, each run carries
 * its own roles and the text is their words joined.
 */
export class Text extends Builder<Node & { kind: "text" }> {
	constructor(
		private readonly text: string | readonly TextSpan[],
		private readonly roles: Roles = {},
	) {
		super();
	}

	protected build() {
		if (typeof this.text === "string")
			return { kind: "text" as const, text: this.text, ...this.roles };
		return {
			kind: "text" as const,
			text: this.text.map((span) => span.text).join(""),
			spans: [...this.text],
			...this.roles,
		};
	}
}

/** A rule separating the siblings around it. */
export class Divider extends Builder<Node & { kind: "divider" }> {
	protected build() {
		return { kind: "divider" as const };
	}
}

/** A short status label, toned by `roles.tone`. */
export class Badge extends Builder<BadgeNode> {
	constructor(
		private readonly text: string,
		private readonly roles: Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "badge" as const, text: this.text, ...this.roles };
	}
}

/** Work in progress, animated by the client. */
export class Spinner extends Builder<Node & { kind: "spinner" }> {
	constructor(private readonly options: { label?: string } & Roles = {}) {
		super();
	}

	protected build() {
		return { kind: "spinner" as const, ...this.options };
	}
}

/**
 * `value` on a scale of `max`, which is not a size bound. Given segments instead of a value, the
 * bar is split into their shares, the value being their sum.
 */
export class ProgressBar extends Builder<Node & { kind: "progress" }> {
	constructor(
		private readonly value: number | readonly ProgressSegment[],
		private readonly options: { max?: number; label?: string } & Roles = {},
	) {
		super();
	}

	protected build() {
		if (typeof this.value === "number")
			return { kind: "progress" as const, value: this.value, ...this.options };
		return {
			kind: "progress" as const,
			value: this.value.reduce((sum, segment) => sum + segment.value, 0),
			segments: [...this.value],
			...this.options,
		};
	}

	/** A progress bar's `max` option is its scale, so it takes no size bound. */
	override max(_cells: number): this {
		throw new Error("A progress bar's max is its scale; pass it as the max option");
	}
}

/** Rows of JSON values keyed by column; a client shows the columns in the order given. */
export class Table extends Builder<Node & { kind: "table" }> {
	constructor(
		private readonly columns: TableColumn[],
		private readonly rows: JsonObject[],
		private readonly roles: Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "table" as const, columns: this.columns, rows: this.rows, ...this.roles };
	}
}

/** Output chunks by id, appended in order. */
export class Log extends Builder<Node & { kind: "log" }> {
	constructor(
		private readonly chunks: LogChunk[],
		private readonly options: Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "log" as const, chunks: this.chunks, ...this.options };
	}
}

/** Markdown text a client renders natively or shows as source. */
export class Markdown extends Builder<Node & { kind: "markdown" }> {
	constructor(
		private readonly markdown: string,
		private readonly roles: Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "markdown" as const, markdown: this.markdown, ...this.roles };
	}
}

/** A code block; `language` is a hint for highlighting, never required. */
export class Code extends Builder<CodeNode> {
	constructor(
		private readonly code: string,
		private readonly options: { language?: string } & Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "code" as const, code: this.code, ...this.options };
	}
}

/** Fields a user fills in, keyed by the required form `id`; `submit` is the form's own Action. */
export class Form extends Builder<FormNode> {
	constructor(
		private readonly fields: FormField[],
		private readonly options: {
			/** Stable identity of the form; its drafts are keyed by it. */
			id: string;
			/** What submitting does; a callback runs on the publisher, a handler reference is named. */
			submit?: ActionInput;
			/** A short lowercase verb a client names its submit affordance with (`save`). */
			verb?: string;
		} & Roles,
	) {
		super();
	}

	protected build(): FormNode {
		const { submit, ...rest } = this.options;
		return {
			kind: "form",
			fields: this.fields,
			...rest,
			...(submit === undefined ? {} : { submit: bindAction(submit) }),
		};
	}
}

/** Time since `since` (ISO time) on the client clock; with `until` the fixed span between them. */
export class Elapsed extends Builder<ElapsedNode> {
	constructor(
		private readonly since: string,
		private readonly options: { until?: string } & Roles = {},
	) {
		super();
	}

	protected build() {
		return { kind: "elapsed" as const, since: this.since, ...this.options };
	}
}

/** A point in time `at` (ISO time); `relative` shows its age on the client clock (`5m ago`). */
export class Timestamp extends Builder<Node & { kind: "timestamp" }> {
	constructor(
		private readonly at: string,
		private readonly roles: Roles & { relative?: boolean } = {},
	) {
		super();
	}

	protected build() {
		return { kind: "timestamp" as const, at: this.at, ...this.roles };
	}
}

/**
 * A call's stored output, read by the client. `storedOutput` is the reference the call recorded,
 * copied verbatim; the call id alone does not name storage.
 */
export class Output extends Builder<OutputNode> {
	constructor(
		private readonly callId: string,
		private readonly storedOutput: { readonly ownerSessionId: string; readonly outputId: string },
		private readonly options: { live?: boolean } = {},
	) {
		super();
	}

	protected build() {
		const { ownerSessionId, outputId } = this.storedOutput;
		return {
			kind: "output" as const,
			callId: this.callId,
			ownerSessionId,
			outputId,
			...this.options,
		};
	}
}

/**
 * A Session's read-only, live transcript, for any place a node goes: a collection item's detail,
 * a column beside other nodes, or a fullscreen overlay's root. A client that does not draw
 * transcripts there shows `transcript://<sessionId>`.
 */
export class Transcript extends Builder<TranscriptNode> {
	constructor(private readonly sessionId: string) {
		super();
	}

	protected build(): TranscriptNode {
		return { kind: "transcript", sessionId: this.sessionId };
	}
}
