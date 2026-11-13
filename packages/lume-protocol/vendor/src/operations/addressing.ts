import type { OperationName } from "./protocol";

/** Operations that name a Session (`sessionId`) and are served by the connection of its family. */
const SESSION_ADDRESSED_OPERATIONS: ReadonlySet<OperationName> = new Set([
	"session.attach",
	"session.get",
	"session.entries",
	"session.tree",
	"session.navigate",
	"session.rename",
	"items.list",
	"items.get",
	"items.answer",
	"items.dismiss",
]);

/**
 * Operations every connection serves for itself whatever it is for: the launch it declares, and
 * the subscriptions it opened.
 */
const CONNECTION_OPERATIONS: ReadonlySet<OperationName> = new Set([
	"app.hello",
	"app.launch",
	"app.leave",
	"app.checkLaunch",
	"app.ensureSession",
	"app.subscribe",
	"app.observe",
	"app.unsubscribe",
	"command.observe",
	"command.unsubscribe",
]);

/**
 * What an operation addresses, which decides the connection that serves it: a client sends it
 * there, and a worker that serves only Session families refuses what addresses none.
 * `connection` is an operation of the connection itself (its hello, launch and subscriptions),
 * which every connection serves and a client sends where its own state lives.
 */
export type OperationAddress =
	| { readonly kind: "connection" }
	| { readonly kind: "attachment"; readonly attachmentId: string }
	| { readonly kind: "session"; readonly sessionId: string }
	| { readonly kind: "created"; readonly id: string }
	| { readonly kind: "none" };

/**
 * The address of `op` with `input`, the one place routing and gating read it from: an attachment
 * (`attachmentId`, or `scope.attachmentId` for commands and assets), else a Session (`sessionId`
 * of an operation that names one), else the id a create or fork gives the Session it makes, which
 * heads a family of its own. Every other operation (listing, search, workspaces, the catalog's
 * pages, commands outside an attachment) addresses none and belongs on the connection that
 * serves those.
 */
export function operationAddress(op: OperationName, input: unknown): OperationAddress {
	if (CONNECTION_OPERATIONS.has(op)) return { kind: "connection" };
	const fields = (typeof input === "object" && input !== null ? input : {}) as {
		readonly sessionId?: unknown;
		readonly id?: unknown;
	};
	for (const attachmentId of namedAttachmentIds(input))
		if (typeof attachmentId === "string") return { kind: "attachment", attachmentId };
	if (SESSION_ADDRESSED_OPERATIONS.has(op) && typeof fields.sessionId === "string")
		return { kind: "session", sessionId: fields.sessionId };
	if ((op === "session.create" || op === "session.fork") && typeof fields.id === "string")
		return { kind: "created", id: fields.id };
	return { kind: "none" };
}

/**
 * Every attachment `input` names: a top-level `attachmentId` and a `scope.attachmentId`, in that
 * order. A request may carry both, and the operation acts through one of them, so authorization
 * checks all of them rather than the first. Values are unchecked wire input, hence `unknown`.
 */
export function namedAttachmentIds(input: unknown): readonly unknown[] {
	if (typeof input !== "object" || input === null) return [];
	const { attachmentId, scope } = input as {
		readonly attachmentId?: unknown;
		readonly scope?: { readonly attachmentId?: unknown } | null;
	};
	return [attachmentId, scope?.attachmentId].filter((id) => id !== undefined);
}

/** Whether `op` with `input` concerns one Session family, so a connection routed to a family serves it. */
export function addressesSessionFamily(op: OperationName, input: unknown): boolean {
	return operationAddress(op, input).kind !== "none";
}
