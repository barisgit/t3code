export { createUuidV7 as createSessionId } from "@repo/protocol";
export {
	type AssetReadInput,
	type AssetReadOptions,
	type AssetResolver,
	inspectAsset,
	readAssetBytes,
} from "./assets/reader";
export {
	browserConnection,
	connectBrowser,
	PairingRequiredError,
	pairBrowser,
} from "./browser/connection";
export { BrowserSession, type BrowserSessionState } from "./browser/session";
export { CommandCatalogClient, type CommandCatalogListener } from "./catalogs/command-client";
export {
	applyCommandDelta,
	applyCommandSnapshot,
	type CommandCatalogState,
	commandCatalogClosed,
	commandCatalogRecovering,
	initialCommandCatalog,
} from "./catalogs/commands";
export { listAllSessions, SessionListError } from "./catalogs/list-sessions";
export {
	applyCatalogEvent,
	applyCatalogSnapshot,
	type CatalogState,
	catalogClosed,
	catalogRecovering,
	initialCatalog,
} from "./catalogs/sessions";
export type { CollectionPort, CollectionView } from "./collections";
export type { CollectionCounts, CollectionGroup } from "./collections/presentation";
export {
	collectionCounts,
	collectionFoldLabel,
	collectionGroups,
	isCollectionRunning,
} from "./collections/presentation";
export { revealCollectionItem } from "./collections/reveal";
export {
	Connection,
	ConnectionClosedError,
	ConnectionRestartedError,
	type HelloOutcome,
	type NegotiatedPeer,
	type NegotiatedRequest,
	NegotiationError,
	type ObservationStream,
	PeerOutdatedError,
	ProtocolRequestError,
	SendInterruptedError,
} from "./connection/connection";
export {
	type ClientFrame,
	DEFAULT_MAX_FRAME_BYTES,
	decodeFrameLine,
	encodeFrame,
	type Frame,
	FrameDecoder,
	type FrameDecoderOptions,
	FrameLimitError,
	type ServerFrame,
} from "./connection/frames";
export { portConnection, servePortConnection } from "./connection/portlink";
export {
	type FramedConnection,
	FrameHub,
	memoryPair,
	streamConnection,
	webSocketConnection,
} from "./connection/transport";
export {
	answerable,
	confirmedOf,
	type ItemDrafts,
	type ItemSendPlan,
	type ItemStep,
	itemSteps,
	knownAnswer,
	knownField,
	knownImageParts,
	otherOf,
	retireItemDrafts,
	selectedOf,
	sendPlan,
	shownAnswer,
	storedAnswer,
	textOf,
} from "./items/form";
export { SessionAttachment } from "./lifecycle/attachment";
export { Client } from "./lifecycle/client";
export type {
	CatalogListener,
	ClientClock,
	ClientHooks,
	ClientOptions,
	ClientRoute,
	SessionAssetSendInput,
	SessionAssetSendResult,
	SessionIdleSettlement,
	SessionListener,
	SessionSendAndWaitInput,
	SessionSendAndWaitOptions,
	SessionSendAndWaitResult,
} from "./lifecycle/contracts";
export { CurrentTransport } from "./lifecycle/current-transport";
export type { SessionItems } from "./lifecycle/items";
export { OwnWork } from "./lifecycle/own-work";
export {
	type RequestErrorCode,
	type RequestEventRecord,
	type RequestOutcome,
	type RequestResultRecord,
	requestEventRecord,
	requestResultRecord,
} from "./lifecycle/request-records";
export { type AccountLimitLines, formatAccountLimits } from "./state/account-limits";
export type {
	Applied,
	AssistantReasoningActivity,
	AssistantTextActivity,
	ChangedDomain,
	EndedBackgroundCall,
	LiveSessionState,
	OlderHistory,
	ReattachFailure,
	SessionErrorNotice,
	SessionViewState,
	ToolActivity,
	TurnFailureDetail,
} from "./state/contracts";
export {
	type ConversationBlock,
	type ConversationMessage,
	type ConversationState,
	type ConversationTool,
	type ConversationTurn,
	conversationBlocks,
	conversationMessages,
} from "./state/conversation";
export { type ExtensionFailureEntry, formatExtensionFailure } from "./state/extension-failure";
export {
	applyEntryPage,
	historyCut,
	historyPruneDue,
	PRUNE_KEEP,
	PRUNE_KEEP_BYTES,
	pruneTranscript,
	RETAINED_BYTE_LIMIT,
	RETAINED_ENTRY_LIMIT,
} from "./state/history";
export { type JournalStep, journalSteps } from "./state/journal";
export { type JournalTurn, journalTurns } from "./state/journal-turns";
export {
	type AccountSwitchNotice,
	accountSwitchNotice,
	type CompactionFailureNotice,
	formatAccountSwitchNotice,
	formatCompactionFailure,
	formatModelFallbackNotice,
	formatSessionError,
	formatStepRetryNotice,
	isSignInFailure,
	type ModelFallbackNotice,
	type StepRetryNotice,
} from "./state/notices";
export { type OpeningTurnInputs, openingTurnInputs } from "./state/opening-inputs";
export { applySessionEvent } from "./state/session";
export { applyAttachSnapshot, initialSessionView } from "./state/snapshot";
export { isRetiredTool } from "./state/tools";
export {
	extendsTranscript,
	type Transcript,
	type TranscriptEntry,
	transcriptIndexOf,
} from "./state/transcript";
export { orderSurfaces } from "./state/ui";
export { filterUirItems, selectedItems } from "./ui/collections";
export { formAnswer, initialFormValues, reconcileFormValues } from "./ui/forms";
export {
	interactionAnswer,
	surfaceAction,
	surfaceIdentity,
	surfacePlacement,
	surfaceTitle,
	surfaceView,
	visibleSurfaces,
} from "./ui/surfaces";
