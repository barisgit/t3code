// Value types and helpers shared by every protocol area; the package index re-exports this barrel.

export {
	type AccountLimit,
	type AccountMoveReason,
	describeAccountLimit,
	type ModelLimits,
	needsSignInOnly,
	type StepAccount,
} from "./accounts";
export {
	ASSET_INLINE_MAX_BYTES,
	ASSET_MEDIA_TYPE_MAX_BYTES,
	ASSET_NAME_MAX_BYTES,
	ASSET_REF_MAX_BYTES,
	type AssetFailure,
	type AssetIngestResult,
	type AssetInputPart,
	type AssetMetadata,
	type AssetRange,
	type AssetRef,
	type AssetResolveResult,
	type AssetScope,
	type InlineAssetSource,
	type MaterializedInput,
	type MaterializedInputPart,
} from "./assets";
export {
	isJsonValue,
	type JsonObject,
	type JsonPrimitive,
	type JsonValue,
	jsonOutput,
	type StoredJson,
	storedJson,
	thrownReason,
} from "./json";
export {
	describeMedia,
	detectImageType,
	formatByteSize,
	type ImageMediaType,
	type ImageSize,
	imageExtension,
	isImageMediaType,
	isTextMediaType,
	type MediaDescription,
	type MediaKind,
	mediaKind,
	pdfDefect,
	pngDefect,
	probeImageSize,
	sniffMediaType,
} from "./media";
export type { MessagePart, MessageRole, ProtocolMessage } from "./messages";
export {
	isSkillReference,
	SKILL_NAME_MAX_LENGTH,
	SKILL_REFERENCE_ARGS_MAX_BYTES,
	SKILL_REFERENCE_PATH_MAX_BYTES,
	type SkillReference,
} from "./skill-reference";
export { type AiTimingSummary, isAiTimingSummary } from "./timing";
export { createUuidV7 } from "./uuid";
export type {
	EncodedBinary,
	JsonProtocolValue,
	ProtocolValue,
	TruncatedValue,
	UnavailableValue,
} from "./values";
export {
	COMMAND_STEP_TITLE_BOUNDS,
	type CommandStepTitle,
	isCommandStepTitle,
	isUiWindowHeader,
	type UiWindowHeader,
} from "./window-header";
export {
	type TrustDecision,
	type TrustRequiredResult,
	type TrustScope,
	type TrustStatus,
	WORKSPACE_COMPLETE_DEFAULT_LIMIT,
	WORKSPACE_COMPLETE_MAX_LIMIT,
	type WorkspaceCompleteInput,
	type WorkspaceCompleteResult,
	type WorkspaceCompletionEntry,
	type WorkspaceCompletionKind,
	type WorkspaceDescriptor,
	type WorkspaceRef,
} from "./workspace";
