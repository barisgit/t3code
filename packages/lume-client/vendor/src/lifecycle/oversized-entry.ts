import type { EntryDescriptor, SessionEntry } from "@repo/protocol";
import { type AssetReadOptions, type AssetResolver, readAssetBytes } from "../assets/reader";

/**
 * The entry an `oversized` page describes: its wire JSON, read in ranges through the attachment
 * so that no frame exceeds the transport's cap. The id check refuses a reference that resolved to
 * another entry's content. `maxFrameBytes` is the transport's frame cap and `signal` stops the
 * ranges; aborting rejects.
 */
export async function readOversizedEntry(
	resolve: AssetResolver,
	attachmentId: string,
	descriptor: EntryDescriptor,
	options: Pick<AssetReadOptions, "maxFrameBytes" | "signal">,
): Promise<SessionEntry> {
	const { bytes } = await readAssetBytes(
		resolve,
		{ scope: { v: 1, attachmentId }, ref: descriptor.content },
		{ ...options, maxBytes: descriptor.bytes },
	);
	const entry = JSON.parse(new TextDecoder().decode(bytes)) as SessionEntry;
	if (entry.id !== descriptor.id) throw new Error(`Entry ${descriptor.id} read as ${entry.id}`);
	return entry;
}
