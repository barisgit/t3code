import type {
	AppEventEnvelope,
	AppObserveResult,
	AppSubscribeResult,
	ObservedAppEvent,
} from "../catalogs/app-events";
import type {
	CommandCatalogDelta,
	CommandObserveResult,
	CommandSubscribeResult,
} from "../catalogs/commands";
import type { ProtocolError } from "../operations/errors";
import type { OperationInput, OperationResult } from "../operations/protocol";
import type { SessionObserveResult } from "../operations/results";
import type { ObservedSessionEvent, SessionEventEnvelope } from "../session/events";
import type {
	AttachmentSnapshot,
	EntryPage,
	SessionDescriptor,
	SessionEntry,
} from "../session/session";
import type { PendingUiInteraction, UiSurfaceState } from "../ui";
import type { ClientFrame, ServerFrame } from "./frames";

/**
 * Non-generic wire aliases: the exact JSON shapes a language-neutral client
 * reads and writes. `schemas/` is generated from these names — see
 * `scripts/generate-schemas.ts` and the drift gate in `test/schemas.integration.test.ts`.
 */
export type WireSessionEventEnvelope = SessionEventEnvelope<ObservedSessionEvent>;
export type WireAppEventEnvelope = AppEventEnvelope<ObservedAppEvent>;
export type WireObservedSessionEvent = ObservedSessionEvent;
export type WireObservedAppEvent = ObservedAppEvent;
export type WireAttachmentSnapshot = AttachmentSnapshot;
export type WireSessionDescriptor = SessionDescriptor;
export type WireSessionEntry = SessionEntry;
export type WireEntryPage = EntryPage;
export type WireAppSubscribeResult = AppSubscribeResult;
export type WireSessionObserveResult = SessionObserveResult;
export type WireAppObserveResult = AppObserveResult;
export type WireCommandCatalogDelta = CommandCatalogDelta;
export type WireCommandSubscribeResult = CommandSubscribeResult;
export type WireCommandObserveResult = CommandObserveResult;
export type WireProtocolError = ProtocolError;
export type WirePendingUiInteraction = PendingUiInteraction;
export type WireUiSurfaceState = UiSurfaceState;

// Frame vocabulary: the transport-level request/response/stream frames.
export type WireClientFrame = ClientFrame;
export type WireServerFrame = ServerFrame;

// Operation surface: input and result shapes for every OperationMap entry.
export type WireAppHelloInput = OperationInput<"app.hello">;
export type WireAppHelloResult = OperationResult<"app.hello">;
export type WireAppPingInput = OperationInput<"app.ping">;
export type WireAppPingResult = OperationResult<"app.ping">;
export type WireAppCatalogPageInput = OperationInput<"app.catalogPage">;
export type WireAppCatalogPageResult = OperationResult<"app.catalogPage">;
export type WireAppSubscribeInput = OperationInput<"app.subscribe">;
export type WireAppObserveInput = OperationInput<"app.observe">;
export type WireAppUnsubscribeInput = OperationInput<"app.unsubscribe">;
export type WireAppUnsubscribeResult = OperationResult<"app.unsubscribe">;
export type WireCommandSubscribeInput = OperationInput<"command.subscribe">;
export type WireCommandObserveInput = OperationInput<"command.observe">;
export type WireCommandUnsubscribeInput = OperationInput<"command.unsubscribe">;
export type WireCommandUnsubscribeResult = OperationResult<"command.unsubscribe">;
export type WireCommandCompleteInput = OperationInput<"command.complete">;
export type WireCommandCompleteResult = OperationResult<"command.complete">;
export type WireCommandInvokeInput = OperationInput<"command.invoke">;
export type WireCommandInvokeResult = OperationResult<"command.invoke">;
export type WireWorkspaceResolveInput = OperationInput<"workspace.resolve">;
export type WireWorkspaceResolveResult = OperationResult<"workspace.resolve">;
export type WireWorkspaceTrustGetInput = OperationInput<"workspace.trust.get">;
export type WireWorkspaceTrustGetResult = OperationResult<"workspace.trust.get">;
export type WireWorkspaceTrustSetInput = OperationInput<"workspace.trust.set">;
export type WireWorkspaceTrustSetResult = OperationResult<"workspace.trust.set">;
export type WireWorkspaceCompleteInput = OperationInput<"workspace.complete">;
export type WireWorkspaceCompleteResult = OperationResult<"workspace.complete">;
export type WireAssetIngestInput = OperationInput<"asset.ingest">;
export type WireAssetIngestResult = OperationResult<"asset.ingest">;
export type WireAssetResolveInput = OperationInput<"asset.resolve">;
export type WireAssetResolveResult = OperationResult<"asset.resolve">;
export type WireSessionListInput = OperationInput<"session.list">;
export type WireSessionListResult = OperationResult<"session.list">;
export type WireSessionSearchInput = OperationInput<"session.search">;
export type WireSessionSearchResult = OperationResult<"session.search">;
export type WireSessionCreateInput = OperationInput<"session.create">;
export type WireSessionCreateResult = OperationResult<"session.create">;
export type WireSessionForkInput = OperationInput<"session.fork">;
export type WireSessionForkResult = OperationResult<"session.fork">;
export type WireSessionTreeInput = OperationInput<"session.tree">;
export type WireSessionTreeResult = OperationResult<"session.tree">;
export type WireSessionNavigateInput = OperationInput<"session.navigate">;
export type WireSessionNavigateResult = OperationResult<"session.navigate">;
export type WireSessionRenameInput = OperationInput<"session.rename">;
export type WireSessionRenameResult = OperationResult<"session.rename">;
export type WireSessionGetInput = OperationInput<"session.get">;
export type WireSessionGetResult = OperationResult<"session.get">;
export type WireSessionEntriesInput = OperationInput<"session.entries">;
export type WireSessionEntriesResult = OperationResult<"session.entries">;
export type WireSessionAttachInput = OperationInput<"session.attach">;
export type WireSessionAttachResult = OperationResult<"session.attach">;
export type WireSessionObserveInput = OperationInput<"session.observe">;
export type WireSessionDetachInput = OperationInput<"session.detach">;
export type WireSessionDetachResult = OperationResult<"session.detach">;
export type WireSessionSendInput = OperationInput<"session.send">;
export type WireSessionSendResult = OperationResult<"session.send">;
export type WireSessionModelsInput = OperationInput<"session.models">;
export type WireSessionModelsResult = OperationResult<"session.models">;
export type WireSessionChooseInput = OperationInput<"session.choose">;
export type WireSessionChooseResult = OperationResult<"session.choose">;
export type WireSessionUpdateConfigInput = OperationInput<"session.updateConfig">;
export type WireSessionUpdateConfigResult = OperationResult<"session.updateConfig">;
export type WireSessionWithdrawQueuedInput = OperationInput<"session.withdrawQueued">;
export type WireSessionWithdrawQueuedResult = OperationResult<"session.withdrawQueued">;
export type WireSessionAbortInput = OperationInput<"session.abort">;
export type WireSessionAbortResult = OperationResult<"session.abort">;
export type WireSessionSkipPreparationInput = OperationInput<"session.skipPreparation">;
export type WireSessionSkipPreparationResult = OperationResult<"session.skipPreparation">;
export type WireSessionStopInput = OperationInput<"session.stop">;
export type WireSessionStopResult = OperationResult<"session.stop">;
export type WireSessionKillCallInput = OperationInput<"session.killCall">;
export type WireSessionKillCallResult = OperationResult<"session.killCall">;
export type WireSessionReadOutputInput = OperationInput<"session.readOutput">;
export type WireSessionReadOutputResult = OperationResult<"session.readOutput">;
export type WireSessionShellInput = OperationInput<"session.shell">;
export type WireSessionShellResult = OperationResult<"session.shell">;
export type WireSessionStopShellInput = OperationInput<"session.stopShell">;
export type WireSessionStopShellResult = OperationResult<"session.stopShell">;
export type WireCompletionCompleteInput = OperationInput<"completion.complete">;
export type WireCompletionCompleteResult = OperationResult<"completion.complete">;
export type WireCompletionCancelInput = OperationInput<"completion.cancel">;
export type WireCompletionCancelResult = OperationResult<"completion.cancel">;
export type WireUiRespondInput = OperationInput<"ui.respond">;
export type WireUiRespondResult = OperationResult<"ui.respond">;
export type WireUiActionInput = OperationInput<"ui.action">;
export type WireUiActionResult = OperationResult<"ui.action">;
export type WireUiOverlayInput = OperationInput<"ui.overlay">;
export type WireUiOverlayResult = OperationResult<"ui.overlay">;
export type WireCollectionOpenInput = OperationInput<"collection.open">;
export type WireCollectionOpenResult = OperationResult<"collection.open">;
export type WireCollectionSetQueryInput = OperationInput<"collection.setQuery">;
export type WireCollectionSetQueryResult = OperationResult<"collection.setQuery">;
export type WireCollectionWindowInput = OperationInput<"collection.window">;
export type WireCollectionWindowResult = OperationResult<"collection.window">;
export type WireCollectionChangesInput = OperationInput<"collection.changes">;
export type WireCollectionChangesResult = OperationResult<"collection.changes">;
export type WireCollectionSummaryInput = OperationInput<"collection.summary">;
export type WireCollectionSummaryResult = OperationResult<"collection.summary">;
export type WireCollectionCancelInput = OperationInput<"collection.cancel">;
export type WireCollectionCancelResult = OperationResult<"collection.cancel">;
export type WireCollectionCloseInput = OperationInput<"collection.close">;
export type WireCollectionCloseResult = OperationResult<"collection.close">;

export type WireAppLaunchInput = OperationInput<"app.launch">;
export type WireAppLaunchResult = OperationResult<"app.launch">;
export type WireAppLeaveInput = OperationInput<"app.leave">;
export type WireAppLeaveResult = OperationResult<"app.leave">;
export type WireAppCheckLaunchInput = OperationInput<"app.checkLaunch">;
export type WireAppCheckLaunchResult = OperationResult<"app.checkLaunch">;
export type WireAppEnsureSessionInput = OperationInput<"app.ensureSession">;
export type WireAppEnsureSessionResult = OperationResult<"app.ensureSession">;

export type WireItemsListInput = OperationInput<"items.list">;
export type WireItemsListResult = OperationResult<"items.list">;
export type WireItemsGetInput = OperationInput<"items.get">;
export type WireItemsGetResult = OperationResult<"items.get">;
export type WireItemsAnswerInput = OperationInput<"items.answer">;
export type WireItemsAnswerResult = OperationResult<"items.answer">;
export type WireItemsDismissInput = OperationInput<"items.dismiss">;
export type WireItemsDismissResult = OperationResult<"items.dismiss">;
