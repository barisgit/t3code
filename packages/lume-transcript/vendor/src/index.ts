// A Session's turns as any reader shows them, from its `events()`: inputs, runs and tool Calls as
// declared machines, folded with `@repo/fold` so a client and a host run the same code, and saved
// as a snapshot one process folds and another carries on.

import { type Snapshot, type Watcher, watch } from "@repo/fold";
import type { InputPresentation, SessionEvent } from "@repo/session-model";
import { transcript } from "./fold";
import type { TranscriptState } from "./state";
import { transcriptView } from "./view";
import type { TranscriptView } from "./view-types";

export {
	type BoundedOutput,
	boundOutput,
	TOOL_OUTPUT_LIMIT_BYTES,
	TOOL_VALUE_OMISSION_LIMIT_BYTES,
} from "./bound";
export {
	humanInput,
	inputTexts,
	sentPresentation,
	shownInput,
	validInputPresentation,
} from "./facts/input";
export { LIVE_THINKING_LIMIT_BYTES } from "./facts/thinking";
export { type WaitPhase, waitMachine } from "./facts/waits";
export { isFinished } from "./finished";
export { TRANSCRIPT_VERSION, transcript } from "./fold";
export { PersistentList } from "./list";
export { type ActivityState, type ActivityView, activityView, liveActivity } from "./live-activity";
export {
	callMachine,
	type InputEvent,
	type InputPhase,
	inputMachine,
	type Outcome,
	type RunEvent,
	type RunPhase,
	runMachine,
} from "./machines";
export { laterTextCall, stepTexts } from "./response";
export type { TranscriptState } from "./state";
export { transcriptView } from "./view";
export type {
	CompactionPart,
	ContextUse,
	DeliveryPart,
	InputPart,
	LinkedRunView,
	LiveThinking,
	MeasuredCompaction,
	MeasuredCompactions,
	ModelUse,
	NoticePart,
	ReasoningPart,
	RecordedUsage,
	ShortStop,
	SwitchPart,
	TextPart,
	ToolPart,
	TranscriptView,
	TurnPart,
	TurnState,
	TurnView,
	WaitPart,
} from "./view-types";
export {
	mergeTranscriptTurn,
	retainTranscript,
	type TranscriptPageTurn,
	transcriptPage,
	transcriptPrefix,
	transcriptUnitBytes,
} from "./window/pages";
export type { InputPresentation };

/** A transcript a reader feeds with one Session's events, from `from` when the fold loads it. */
export function watchTranscript(
	from?: Snapshot,
): Watcher<TranscriptState, SessionEvent, TranscriptView> {
	return watch(transcript, transcriptView(), from);
}

export { TranscriptPageIndex } from "./window/page-index";
