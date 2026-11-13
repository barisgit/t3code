import type {
	CommandCatalogDelta,
	CommandCatalogRevision,
	CommandCatalogSnapshot,
	CommandDescriptor,
	CommandScopeContext,
} from "@repo/protocol";

export interface CommandCatalogState {
	readonly scope: CommandScopeContext;
	readonly catalogRevision?: CommandCatalogRevision;
	readonly commands: readonly CommandDescriptor[];
	readonly byId: ReadonlyMap<string, CommandDescriptor>;
	readonly status: "recovering" | "live" | "closed";
}

/** An empty catalog for `scope`, recovering until its first snapshot arrives. */
export function initialCommandCatalog(scope: CommandScopeContext): CommandCatalogState {
	return { scope, commands: [], byId: new Map(), status: "recovering" };
}

/** Replace the commands from a snapshot and go live at its revision. */
export function applyCommandSnapshot(
	state: CommandCatalogState,
	snapshot: CommandCatalogSnapshot,
): CommandCatalogState {
	const commands = order(snapshot.commands);
	return {
		...state,
		catalogRevision: snapshot.catalogRevision,
		commands,
		byId: new Map(commands.map((command) => [command.id, command])),
		status: "live",
	};
}

/**
 * Fold one gap-free delta. Duplicate/already-applied revisions are ignored;
 * a non-current base asks the owner to recover from a fresh snapshot.
 */
export function applyCommandDelta(
	state: CommandCatalogState,
	delta: CommandCatalogDelta,
): { readonly state: CommandCatalogState; readonly resetRequired: boolean } {
	if (state.status !== "live" || state.catalogRevision === undefined)
		return { state, resetRequired: true };
	if (delta.toRevision === state.catalogRevision) return { state, resetRequired: false };
	if (delta.fromRevision !== state.catalogRevision) return { state, resetRequired: true };

	const byId = new Map(state.byId);
	for (const id of delta.removed) byId.delete(id);
	for (const command of delta.upserted) byId.set(command.id, command);
	const commands = order([...byId.values()]);
	return {
		state: { ...state, catalogRevision: delta.toRevision, commands, byId },
		resetRequired: false,
	};
}

/** Drop the commands while the owner recovers, optionally into a new scope. */
export function commandCatalogRecovering(
	state: CommandCatalogState,
	scope: CommandScopeContext = state.scope,
): CommandCatalogState {
	return { scope, commands: [], byId: new Map(), status: "recovering" };
}

/** Drop the commands for good; the scope stays for readers of the closed state. */
export function commandCatalogClosed(state: CommandCatalogState): CommandCatalogState {
	return { ...state, commands: [], byId: new Map(), status: "closed" };
}

function order(commands: readonly CommandDescriptor[]): readonly CommandDescriptor[] {
	return [...commands].sort((left, right) => compareCodePoints(left.id, right.id));
}

function compareCodePoints(left: string, right: string): number {
	let leftIndex = 0;
	let rightIndex = 0;

	while (leftIndex < left.length && rightIndex < right.length) {
		const leftCodePoint = left.codePointAt(leftIndex) as number;
		const rightCodePoint = right.codePointAt(rightIndex) as number;
		if (leftCodePoint !== rightCodePoint) return leftCodePoint < rightCodePoint ? -1 : 1;
		leftIndex += leftCodePoint > 0xffff ? 2 : 1;
		rightIndex += rightCodePoint > 0xffff ? 2 : 1;
	}
	if (leftIndex < left.length) return 1;
	return rightIndex < right.length ? -1 : 0;
}
