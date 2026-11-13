/**
 * The host contained a failure of an extension's contribution and recorded why. Written once per
 * distinct reason of an (extension, seam, subject) per activation; never part of model history.
 * Clients show it as an error naming the extension.
 */
export interface ExtensionFailureEntry {
	readonly kind: "extension_failure";
	readonly version: number;
	readonly ext: string;
	/** Where the host contained it, such as `tool`; open-ended so new seams are additive. */
	readonly seam: string;
	/** The part that failed, such as a tool name or a section id. */
	readonly subject?: string;
	/** The failure's message, masked and bounded by the host. */
	readonly reason: string;
	readonly turnId?: string;
}
