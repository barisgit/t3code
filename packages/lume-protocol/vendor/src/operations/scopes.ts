import type { OperationName } from "./protocol";

/**
 * What a connection's grant can hold. A scope names what an operation does to the host, not a
 * boundary around what a caller who holds it can cause: `operate` reaches a model that runs
 * commands as the host's user, and `terminal` is a shell as that user, so only a grant limited to
 * `read` restricts a caller.
 */
export const SCOPES = ["read", "operate", "terminal", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * The scope each operation needs, `none` for an operation any connection may invoke. Exhaustive
 * over {@link OPERATION_NAMES}: an operation added without an entry fails to compile. Every
 * operation a preview attachment refuses needs more than `read`.
 */
export const OPERATION_SCOPES = {
	"app.hello": "none",
	"app.ping": "none",
	"app.launch": "read",
	"app.leave": "operate",
	"app.checkLaunch": "read",
	"app.ensureSession": "operate",
	"app.subscribe": "read",
	"app.catalogPage": "read",
	"app.observe": "read",
	"app.unsubscribe": "read",
	"command.subscribe": "read",
	"command.observe": "read",
	"command.unsubscribe": "read",
	"command.complete": "read",
	"command.invoke": "operate",
	"workspace.resolve": "read",
	"workspace.trust.get": "read",
	"workspace.trust.set": "admin",
	"workspace.complete": "read",
	"asset.ingest": "operate",
	"asset.resolve": "read",
	"session.list": "read",
	"session.search": "read",
	"session.create": "operate",
	"session.fork": "operate",
	"session.tree": "read",
	"session.navigate": "operate",
	"session.rename": "operate",
	"session.get": "read",
	"session.entries": "read",
	"session.attach": "read",
	"session.observe": "read",
	"session.detach": "read",
	"session.send": "operate",
	"session.withdrawQueued": "operate",
	"session.updateConfig": "operate",
	"session.models": "read",
	"session.abort": "operate",
	"session.stop": "operate",
	"session.skipPreparation": "operate",
	"session.choose": "operate",
	"session.killCall": "operate",
	"session.readOutput": "read",
	"session.shell": "terminal",
	"session.stopShell": "terminal",
	"collection.open": "read",
	"collection.setQuery": "read",
	"collection.window": "read",
	"collection.changes": "read",
	"collection.summary": "read",
	"collection.cancel": "operate",
	"collection.close": "read",
	"items.list": "read",
	"items.get": "read",
	"items.answer": "operate",
	"items.dismiss": "operate",
	"completion.complete": "read",
	"completion.cancel": "read",
	"ui.respond": "operate",
	"ui.action": "operate",
	"ui.overlay": "operate",
} as const satisfies Record<OperationName, Scope | "none">;

/** The scope `operation` needs, or `undefined` for a name outside the protocol. */
export function requiredScope(operation: string): Scope | "none" | undefined {
	// Own properties only: an inherited name such as `toString` is not an operation.
	return Object.hasOwn(OPERATION_SCOPES, operation)
		? OPERATION_SCOPES[operation as OperationName]
		: undefined;
}
