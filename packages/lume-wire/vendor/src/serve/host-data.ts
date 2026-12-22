import { type HostDataPage, hostDataPageAfter, SettingsRejected } from "@repo/session-model";
import { fitsFrame, jsonBytes, MAX_FRAME_BYTES } from "../connection";
import { RemoteError, type Response, tooLarge } from "../frames";
import { relayed, untilAborted } from "./abort";
import type { Caller, Frame } from "./dispatch";

function hostDataOf({ backend }: Caller): NonNullable<Caller["backend"]["host"]> {
	if (backend.host === undefined)
		throw new RemoteError("unavailable", "This backend does not serve host data.");
	return backend.host;
}

/** Keeps each page within the actual frame budget and continues just after the last item sent. */
export async function* listHostData(
	{ id, args: [query] }: Frame<"host.list">,
	caller: Caller,
): AsyncGenerator<Response> {
	const { signal, maxFrameBytes } = caller;
	try {
		const page = await untilAborted(
			hostDataOf(caller).list({ ...query, topics: [...new Set(query.topics)] }),
			signal,
		);
		const limit = Math.min(maxFrameBytes, MAX_FRAME_BYTES);
		const value = fitted(id, page, limit);
		yield value === undefined ? tooLarge(id, limit) : { id, value };
	} catch (error) {
		if (!(error instanceof SettingsRejected) || error.refusal.code !== "unavailable") throw error;
		yield { id, error: { code: "unavailable", message: error.message } };
	}
}

/** Pulled as the peer reads. An oversized batch crosses as a reset at that buffer position. */
export async function* watchHostData(
	{ id, args: [options] }: Frame<"host.watch">,
	caller: Caller,
): AsyncGenerator<Response> {
	const { signal, maxFrameBytes } = caller;
	const changes = hostDataOf(caller).watch({
		...options,
		topics: [...new Set(options.topics)],
		signal,
	});
	const limit = Math.min(maxFrameBytes, MAX_FRAME_BYTES);
	for await (const change of relayed(changes, signal)) {
		const frame = { id, change };
		yield fitsFrame(frame, limit) ? frame : { id, change: { reset: true, cursor: change.cursor } };
	}
	yield { id, end: true };
}

function fitted(id: number, page: HostDataPage, limit: number): HostDataPage | undefined {
	if (fitsFrame({ id, value: page }, limit)) return page;
	const { items, cursor } = page;
	const empty = { items: [], ...(cursor === undefined ? {} : { cursor }) };
	const base = jsonBytes({ id, value: empty });
	let bytes = 0;
	let count = 0;
	let next: string | undefined;
	for (const [index, item] of items.entries()) {
		bytes += jsonBytes(item) + (index === 0 ? 0 : 1);
		if (bytes + base > limit) break;
		const candidate = hostDataPageAfter(item);
		if (bytes + jsonBytes({ id, value: { ...empty, next: candidate } }) > limit) continue;
		count = index + 1;
		next = candidate;
	}
	return next === undefined ? undefined : { ...empty, items: items.slice(0, count), next };
}
