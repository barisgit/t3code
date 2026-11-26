import type { TranscriptState } from "./state";
import type { TranscriptView } from "./view-types";

// One reader's view of the transcript state. The fold keeps the turns as immutable views in a
// persistent list (`turns.ts`), so a view shows that list as it is and changes nothing in the
// state; several views can show one state.

/** A new view of transcript states: the same object until the state changes. */
export function transcriptView(): (state: TranscriptState) => TranscriptView {
	let last: { readonly state: TranscriptState; version: number; view: TranscriptView } | undefined;
	return (state) => {
		if (last?.state === state && last.version === state.version) return last.view;
		const { status, usage, cost, model, context, selection, selected } = state;
		const view = {
			...(status === undefined ? {} : { status }),
			turns: state.turns,
			...(usage === undefined ? {} : { usage }),
			...(cost === undefined ? {} : { cost }),
			...(context === undefined ? {} : { context }),
			...(model === undefined ? {} : { model }),
			...(selection === undefined ? {} : { selection }),
			...(selected === undefined ? {} : { selected }),
		};
		last = { state, version: state.version, view };
		return view;
	};
}
