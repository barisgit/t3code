import { folder } from "@repo/fold";
import {
	atSessionCursor,
	type SessionEvent,
	type SessionFold,
	UnservedFoldError,
} from "@repo/session-model";

/** The fold of `folds` that `options` names, at its version; refused as unserved otherwise. */
export function served(
	folds: readonly SessionFold<unknown>[],
	options: { readonly fold: string; readonly version: number },
): SessionFold<unknown> {
	const fold = folds.find((each) => each.name === options.fold);
	if (fold === undefined)
		throw new UnservedFoldError("unserved-fold", options.fold, options.version);
	if (fold.version !== options.version)
		throw new UnservedFoldError("unserved-version", fold.name, options.version, fold.version);
	return fold;
}

/** `fold`'s folder of `events`, as a host serves it. */
export async function foldAll(fold: SessionFold<unknown>, events: AsyncIterable<SessionEvent>) {
	const folded = folder(atSessionCursor(fold));
	for await (const event of events) folded.read(event);
	return folded;
}
