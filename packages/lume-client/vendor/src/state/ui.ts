import type { UiSurfaceState } from "@repo/protocol";
import type { Applied, SessionEventOf, SessionViewState } from "./contracts";

/** `ui.surface.updated`: a surface at or below the retained revision changes nothing. */
export function applySurfaceUpdated(
	state: SessionViewState,
	event: SessionEventOf<"ui.surface.updated">,
): Applied {
	const current = state.surfaces.find(
		(surface) => surface.ext === event.surface.ext && surface.key === event.surface.key,
	);
	if (current && event.surface.revision <= current.revision) return { state, changed: [] };

	const surfaces = orderSurfaces([
		...state.surfaces.filter(
			(surface) => surface.ext !== event.surface.ext || surface.key !== event.surface.key,
		),
		event.surface,
	]);
	return { state: { ...state, surfaces }, changed: ["surfaces"] };
}

/** `ui.surface.closed`: closing a surface that is not open changes nothing. */
export function applySurfaceClosed(
	state: SessionViewState,
	event: SessionEventOf<"ui.surface.closed">,
): Applied {
	const surfaces = state.surfaces.filter(
		(surface) => surface.ext !== event.ext || surface.key !== event.key,
	);
	if (surfaces.length === state.surfaces.length) return { state, changed: [] };
	return { state: { ...state, surfaces }, changed: ["surfaces"] };
}

/** `ui.request`: a request already pending changes nothing. */
export function applyUiRequest(
	state: SessionViewState,
	event: SessionEventOf<"ui.request">,
): Applied {
	if (
		state.pendingInteractions.some(
			(interaction) => interaction.requestId === event.request.requestId,
		)
	) {
		return { state, changed: [] };
	}

	return {
		state: { ...state, pendingInteractions: [...state.pendingInteractions, event.request] },
		changed: ["pendingInteractions"],
	};
}

/** `ui.request.resolved`: resolving a request that is not pending changes nothing. */
export function applyUiRequestResolved(
	state: SessionViewState,
	event: SessionEventOf<"ui.request.resolved">,
): Applied {
	const pendingInteractions = state.pendingInteractions.filter(
		(interaction) => interaction.requestId !== event.requestId,
	);
	if (pendingInteractions.length === state.pendingInteractions.length) {
		return { state, changed: [] };
	}
	return { state: { ...state, pendingInteractions }, changed: ["pendingInteractions"] };
}

/** Deterministic UIR ordering: declared order, extension id, then key. */
export function orderSurfaces(surfaces: readonly UiSurfaceState[]): readonly UiSurfaceState[] {
	return [...surfaces].sort(
		(a, b) => a.order - b.order || a.ext.localeCompare(b.ext) || a.key.localeCompare(b.key),
	);
}
