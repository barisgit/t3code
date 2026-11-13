import type { JsonValue, OperationMap, UiSurfaceState } from "@repo/protocol";
import { type Action, parseViewTolerant, resolveViewForRender, type View } from "@repo/uir";
import { orderSurfaces } from "../state/ui";

/** Browser-style placement: sidebar sections become Session tabs, overlays stay separate. */
export function surfacePlacement(
	surface: UiSurfaceState,
): "tab" | "composer" | "notice" | "overlay" {
	if (surface.area === "sidebar") return "tab";
	if (surface.area === "notice") return "notice";
	if (surface.area === "overlay") return "overlay";
	return "composer";
}

/** Stable identity includes the publication instance, so a reopened surface has fresh local state. */
export function surfaceIdentity(surface: UiSurfaceState): string {
	return JSON.stringify([surface.ext, surface.key, surface.instance]);
}

/** A header's breadcrumb, with a publisher/key label when it has no title. */
export function surfaceTitle(surface: Pick<UiSurfaceState, "header" | "ext" | "key">): string {
	return surface.header?.title?.join(" › ") ?? `${surface.ext} / ${surface.key}`;
}

/** Order publications for display, excluding overlays when the attachment cannot operate. */
export function visibleSurfaces(
	surfaces: readonly UiSurfaceState[],
	operate: boolean,
): readonly UiSurfaceState[] {
	return orderSurfaces(surfaces).filter((surface) => operate || surface.area !== "overlay");
}

/** Parse newer peers tolerantly, then apply the shared semantic fallback contract. */
export function surfaceView(view: unknown, owner: string, renderers: ReadonlySet<string>): View {
	const parsed = parseViewTolerant(view);
	return parsed === undefined
		? { uir: 1, root: { kind: "text", text: `Unsupported UI: ${owner}/view` } }
		: resolveViewForRender(parsed, { owner, renderers });
}

/** Copy published opaque invocation data; user input must never replace the publisher's params. */
export function surfaceAction(
	surface: UiSurfaceState,
	action: Action,
	requestId: string,
	input?: JsonValue,
): Omit<OperationMap["ui.action"]["input"], "attachmentId"> {
	return {
		ext: surface.ext,
		key: surface.key,
		instance: surface.instance,
		revision: surface.revision,
		requestId,
		name: action.invoke.name,
		params: action.invoke.params ?? {},
		...(input === undefined ? {} : { input }),
	};
}

/** Only the protocol's reserved dialog choice action answers a request; other names are opaque. */
export function interactionAnswer(action: Action): JsonValue | undefined {
	return action.invoke.name === "ui.select" ? action.invoke.params : undefined;
}
