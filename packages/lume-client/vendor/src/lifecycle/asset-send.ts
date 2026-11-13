import type { AssetMetadata, OperationMap } from "@repo/protocol";
import { ProtocolRequestError } from "../connection/connection";
import type {
	SessionAssetSendInput,
	SessionAssetSendResult,
	SessionSendAndWaitInput,
} from "./contracts";

type SendInput = Omit<OperationMap["session.send"]["input"], "attachmentId">;

/**
 * The attachment operations a send composes. Both resolve the attachment at call time, so a send
 * that spans recovery uses the lease current at each request.
 */
export interface AssetSendPort {
	ingest(
		source: OperationMap["asset.ingest"]["input"]["source"],
	): Promise<OperationMap["asset.ingest"]["result"]>;
	send(input: SendInput): Promise<OperationMap["session.send"]["result"]>;
}

/**
 * Send `input`, ingesting its assets first when it has any. `beforeSend` runs after the assets are
 * staged and immediately before `session.send`. Request failures come back as send-stage data.
 */
export function sendComposed(
	port: AssetSendPort,
	input: SessionSendAndWaitInput,
	beforeSend: () => void,
): Promise<SessionAssetSendResult> {
	if ((input.assets?.length ?? 0) > 0) {
		return sendWithAssets(
			port,
			{ message: input.message, assets: input.assets ?? [], ...sendOptions(input) },
			beforeSend,
		);
	}

	return sendPlain(port, input, beforeSend);
}

/**
 * Ingest each source in order, then send the message with one asset part per ingested asset
 * appended to its content. An ingest failure stops before the send and reports the source.
 */
export async function sendWithAssets(
	port: AssetSendPort,
	input: SessionAssetSendInput,
	beforeSend: () => void = () => undefined,
): Promise<SessionAssetSendResult> {
	const assets: AssetMetadata[] = [];
	for (const [sourceIndex, source] of input.assets.entries()) {
		const result = await port.ingest(source);
		if (!result.ok) {
			return { ok: false, stage: "ingest", sourceIndex, error: result.error, orphans: assets };
		}
		assets.push(result.asset);
	}

	const message = withAssetContent(input.message, assets);

	try {
		beforeSend();
		const sent = await port.send({ message, ...sendOptions(input) });
		if (!sent.accepted) {
			return { ok: false, stage: "send", error: sent.error, orphans: assets };
		}
		return { ok: true, assets };
	} catch (error) {
		if (error instanceof ProtocolRequestError) {
			return { ok: false, stage: "send", error: error.error, orphans: assets };
		}
		throw error;
	}
}

/** The message as sent: its content as parts, followed by one asset part per asset. */
function withAssetContent(
	message: SendInput["message"],
	assets: readonly AssetMetadata[],
): SendInput["message"] {
	const content =
		typeof message.content === "string"
			? [{ type: "text" as const, text: message.content }]
			: [...message.content];
	content.push(
		...assets.map((asset) => ({
			v: 1 as const,
			type: "asset" as const,
			ref: asset.ref,
			mediaType: asset.mediaType,
			...(asset.name === undefined ? {} : { name: asset.name }),
			byteLength: asset.byteLength,
		})),
	);
	return { ...message, content };
}

/** Without assets the message goes out unchanged, string content included. */
async function sendPlain(
	port: AssetSendPort,
	input: SessionSendAndWaitInput,
	beforeSend: () => void,
): Promise<SessionAssetSendResult> {
	try {
		beforeSend();
		const result = await port.send({ message: input.message, ...sendOptions(input) });
		return result.accepted
			? { ok: true, assets: [] }
			: { ok: false, stage: "send", error: result.error, orphans: [] };
	} catch (error) {
		if (!(error instanceof ProtocolRequestError)) throw error;
		return { ok: false, stage: "send", error: error.error, orphans: [] };
	}
}

function sendOptions(
	input: Pick<SessionSendAndWaitInput, "delivery" | "skillReference" | "inputId">,
): Omit<SendInput, "message"> {
	return {
		...(input.inputId === undefined ? {} : { inputId: input.inputId }),
		...(input.delivery === undefined ? {} : { delivery: input.delivery }),
		...(input.skillReference === undefined ? {} : { skillReference: input.skillReference }),
	};
}
