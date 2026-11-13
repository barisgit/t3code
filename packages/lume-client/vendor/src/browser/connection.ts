import { type FramedConnection, webSocketConnection } from "../connection/transport";
import { Client } from "../lifecycle/client";
import type { ClientOptions, ClientRoute } from "../lifecycle/contracts";

/** A missing or expired host cookie needs a new pairing code, not an automatic retry. */
export class PairingRequiredError extends Error {
	constructor() {
		super("Pair this browser with the host.");
		this.name = "PairingRequiredError";
	}
}

/** Exchanges a one-use pairing code for the host-only cookie; never stores the code. */
export async function pairBrowser(baseUrl: string, code: string): Promise<void> {
	await authPost(baseUrl, "pair", { code });
}

/**
 * One ticket per socket, including worker replacement routes. The browser supplies Origin and
 * Cookie itself. Observe outdated errors before the SDK consumes them, including route hellos.
 */
export function browserConnection(
	baseUrl: string,
	onOutdated: () => void,
): (route: ClientRoute) => Promise<FramedConnection> {
	return async (route) => {
		const body: unknown = await (await authPost(baseUrl, "socket-ticket")).json();
		if (
			typeof body !== "object" ||
			body === null ||
			!("ticket" in body) ||
			typeof body.ticket !== "string"
		)
			throw new Error("The host returned an invalid socket ticket.");
		const url = new URL("/ws", baseUrl);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		url.search = new URLSearchParams({
			ticket: body.ticket,
			route: JSON.stringify(route),
		}).toString();
		const link = await webSocketConnection(url.href);
		link.onFrame((frame) => {
			if (frame.t === "err" && frame.error.code === "client_outdated") onOutdated();
		});
		return link;
	};
}

/** Connects a same-origin browser without coupling the headless SDK to a document or framework. */
export async function connectBrowser(
	baseUrl: string,
	onOutdated: () => void,
	options: Omit<ClientOptions, "open"> = {},
): Promise<Client> {
	const open = browserConnection(baseUrl, onOutdated);
	return Client.connect(await open({ type: "home" }), { ...options, open });
}

async function authPost(
	baseUrl: string,
	action: "pair" | "socket-ticket",
	body?: { readonly code: string },
) {
	const response = await fetch(new URL(`/api/auth/${action}`, baseUrl), {
		method: "POST",
		credentials: "same-origin",
		signal: AbortSignal.timeout(15_000),
		...(body === undefined
			? {}
			: {
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
	});
	if (response.status === 401) {
		if (action === "pair") throw new Error("The pairing code is invalid or expired.");
		throw new PairingRequiredError();
	}
	if (!response.ok) throw new Error(`Host authentication failed (HTTP ${response.status}).`);
	return response;
}
