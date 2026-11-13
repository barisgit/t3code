import type { AssistantTextSnapshotBounds } from "./events";
import type { CompactionReason, EntryId } from "./session";

/** Provisional generated summary prefix, bounded to 65,536 UTF-8 bytes by the producer. */
export interface CompactionSummarySnapshot {
	readonly text: string;
	readonly bounds: AssistantTextSnapshotBounds;
}

/** Running compaction recovery state; observations never represent an accepted checkpoint. */
export interface CompactionSnapshot {
	/** Reserved checkpoint identity; absent from older producers. */
	readonly entryId?: EntryId;
	/** Latest replaceable observation, not durable summary text. */
	readonly summary?: CompactionSummarySnapshot;
	readonly reason: CompactionReason;
	/** Epoch milliseconds. */
	readonly startedAt: number;
}
