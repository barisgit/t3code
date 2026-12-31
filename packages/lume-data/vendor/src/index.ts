// Plain data shared by every layer: JSON and schemas with a data form, messages with ids, the tool
// offer, declaration tokens, steps, turns, loop events and tool results, and the general helpers
// over them (ids, media sniffing, byte formats, line paging, output cuts, asset limits). It loads
// no other workspace and does no IO, so a client, a store or a native binding reads these shapes without a
// layer above.

export {
	ASSET_INLINE_MAX_BYTES,
	ASSET_MEDIA_TYPE_MAX_BYTES,
	ASSET_NAME_MAX_BYTES,
	ASSET_REF_MAX_BYTES,
} from "./assets";
export { type Declaration, declaration, type None } from "./declaration";
export { type Failure, failureSchema } from "./failure";
export { createUuidV7 } from "./ids";
export {
	MAX_IMAGE_SIDE,
	type NormalizedImage,
	normalizeImage,
	type ShrinkFormat,
	type ShrinkImage,
	type ShrinkRequest,
	type ShrinkResult,
} from "./image-normalize";
export {
	isJsonValue,
	type Json,
	type JsonObject,
	type JsonPrimitive,
	jsonEqual,
	jsonOutput,
	optionalJsonOutput,
	retainedJsonBytes,
	type StoredJson,
	storedJson,
	thrownReason,
} from "./json";
export { type JsonValidationData, jsonValidationData, validateUnchanged } from "./json-validation";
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
export {
	type AssistantPart,
	type Message,
	messageSchema,
	type Origin,
	type ToolOffer,
	type ToolResultPart,
	type UserMediaPart,
	type UserPart,
	user,
} from "./message";
export {
	type CutFact,
	type CutKeep,
	clipUtf8,
	cutFact,
	cutOutput,
	describeShown,
	formatByteLimit,
	formatCount,
	type OutputCut,
	type OutputLimits,
	renderCut,
} from "./output-cut";
export {
	type PageRequest,
	pageText,
	READ_MAX_BYTES,
	readFileTooLargeMessage,
	type TextPage,
} from "./paging";
export { mediaChars, messageChars } from "./request-size";
export {
	dataSchema,
	fromJsonSchema,
	type JsonSchema,
	type Schema,
	type SchemaIssue,
	type SchemaOptions,
	type SchemaResult,
	schemaProblem,
	toJsonSchema,
} from "./schema";
export {
	type Cost,
	type FailureCause,
	type Quota,
	type QuotaWindow,
	type ReportedUsage,
	type Step,
	type StepMeta,
	stepSchema,
	type Timing,
	type ToolCall,
	UNKNOWN_USAGE,
	type Usage,
} from "./step";
export { TOOL_ACTIVITY_KINDS, type ToolActivityKind } from "./tool-activity";
export { type ToolResultData, type ToolResultMedia, toolResultSchema } from "./tool-result";
export {
	type LoopEvent,
	type ReasoningSpan,
	type Turn,
	type TurnMeta,
	type TurnResult,
	turnResult,
	turnResultSchema,
} from "./turn";
