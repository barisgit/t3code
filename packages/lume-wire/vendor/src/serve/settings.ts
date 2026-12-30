import { isJsonValue } from "@repo/data";
import { type SettingsIssue, SettingsRejected } from "@repo/session-model";
import { jsonBytes } from "../connection";
import { secretOperations } from "../envelope";
import type { ErrorBody, Response } from "../frames";
import { untilAborted } from "./abort";
import type { Caller, Dispatched, Frame } from "./dispatch";
import type { Backend } from "./reach";

/** Classify secret-bearing requests before looking at any value. */
export function needsProtection(backend: Backend, request: Dispatched): boolean {
	if (secretOperations.has(request.op)) return true;
	if (request.op !== "settings.set" || backend.settings === undefined) return false;
	if (backend.isSecretSetting === undefined) return true;
	const input: unknown = request.args[0];
	if (typeof input !== "object" || input === null) return false;
	const owner: unknown = Object.getOwnPropertyDescriptor(input, "owner")?.value;
	const path: unknown = Object.getOwnPropertyDescriptor(input, "path")?.value;
	return typeof owner === "string" && stringPath(path) && backend.isSecretSetting(owner, path);
}

function stringPath(path: unknown): path is readonly string[] {
	return Array.isArray(path) && path.every((key: unknown) => typeof key === "string");
}

export const settingsFrames = {
	async *"settings.view"({ id, args: [input] }: Frame<"settings.view">, at: Caller) {
		if (!(await at.reach(input.session))) {
			yield {
				id,
				error: { code: "unauthorized", message: "Not permitted: settings.view." },
			} satisfies Response;
			return;
		}
		yield await answer(id, at, () => at.backend.settings?.view(input));
	},
	async *"settings.set"({ id, args: [input] }: Frame<"settings.set">, at: Caller) {
		yield await answer(id, at, () => at.backend.settings?.set(input));
	},
	async *"settings.reset"({ id, args: [input] }: Frame<"settings.reset">, at: Caller) {
		yield await answer(id, at, () => at.backend.settings?.reset(input));
	},
	async *"settings.repair"({ id, args: [input] }: Frame<"settings.repair">, at: Caller) {
		yield await answer(id, at, () => at.backend.settings?.repair(input));
	},
	async *"clientSettings.write"({ id, args: [input] }: Frame<"clientSettings.write">, at: Caller) {
		yield await answer(
			id,
			at,
			() => at.backend.clientSettings?.write(input),
			"clientSettings.write",
		);
	},
	async *"models.favorite"({ id, args: [input] }: Frame<"models.favorite">, at: Caller) {
		yield await answer(id, at, () => at.backend.models?.favorite(input));
	},
};

async function answer(
	id: number,
	at: Caller,
	operation: () => Promise<unknown> | undefined,
	clientOperation?: "clientSettings.write",
): Promise<Response> {
	try {
		const pending = operation();
		if (pending === undefined) return { id, error: NO_SETTINGS };
		const value = await untilAborted(pending, at.signal);
		if (isJsonValue(value)) return { id, value };
		return { id, error: NO_SETTINGS };
	} catch (error) {
		if (error instanceof SettingsRejected) {
			// The client document store builds this message from the file location and fixed remedy.
			if (clientOperation === "clientSettings.write" && error.refusal.code === "unavailable")
				return { id, error: { code: "unavailable", message: error.message } };
			return { id, error: refusal(id, at.maxFrameBytes, error) };
		}
		if (error instanceof Error && error.name === "NotFoundError")
			return { id, error: { code: "not-found", message: "No such settings owner or Session." } };
		// A failed backing or validator might include input in its exception. Do not send it.
		return { id, error: { code: "unavailable", message: "Unable to serve settings." } };
	}
}

const NO_SETTINGS = {
	code: "unavailable",
	message: "This backend does not serve settings.",
} as const;
const ISSUE_LIMIT = 32;
const DETAIL_BYTES = 8192;

function refusal(id: number, frameBytes: number, { refusal }: SettingsRejected): ErrorBody {
	if (refusal.code === "invalid") {
		const issues: SettingsIssue[] = [];
		const answer = { code: "invalid", message: "The settings edit is invalid.", issues } as const;
		const budget = Math.min(DETAIL_BYTES - 2, frameBytes - jsonBytes({ id, error: answer }));
		let bytes = 0;
		for (const issue of refusal.issues.slice(0, ISSUE_LIMIT)) {
			const added = jsonBytes(issue) + (issues.length === 0 ? 0 : 1);
			if (bytes + added > budget) break;
			bytes += added;
			issues.push(issue);
		}
		return answer;
	}
	if (refusal.code === "too-large")
		return { code: "too-large", message: "The client document is too large." };
	const source = refusal.source;
	const unavailable = { code: "unavailable", message: "That setting is unavailable." } as const;
	const summarized = { ...unavailable, source };
	return source !== undefined &&
		jsonBytes(source) <= DETAIL_BYTES &&
		jsonBytes({ id, error: summarized }) <= frameBytes
		? { ...unavailable, source }
		: unavailable;
}
