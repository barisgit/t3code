/**
 * The hello minor that introduced each behavior a peer of the same major may lack: an older peer
 * ignores an input field it does not know, so a sender that relies on the behavior checks the
 * minor its peer's hello reported (see {@link peerSupports}) before it does. `label` names the
 * behavior in the failure shown when the peer cannot do it. Add an entry with each minor bump that
 * a sender must not assume.
 */
export const PROTOCOL_FEATURES = {
	/** `session.choose`, and roles, thinking levels and favorites in `session.models`. */
	sessionChoices: { minor: 11, label: "choosing a preset, role, model or thinking level" },
	/** Source-aware withdrawal that leaves extension sends queued. */
	userOnlyWithdrawal: { minor: 10, label: "user-only queued input withdrawal" },
	/** Ordered image assets in text/Other item answers, admitted in the target Session. */
	itemAnswerImages: { minor: 7, label: "image attachments in question answers" },
	/** Stop unattended Session work when leaving just one attachment. */
	attachmentLeave: { minor: 9, label: "attachment-scoped stop intent" },
	/** Session model listing and non-durable, schema-validated extension inputs. */
	sessionInputs: { minor: 8, label: "Session models and extension inputs" },
	/** `app.ensureSession` with `restore`: resolves to the named Session whatever the launch selects. */
	ensureRestore: { minor: 2, label: "restoring an ensured Session" },
	/** The `collection.*` operations and `AttachmentSnapshot.collections`. */
	collections: { minor: 3, label: "collections" },
	/** `items.list` with `scope: "tree"`, and the `items_tree_changed` event that follows the tree. */
	itemsTree: { minor: 4, label: "listing the open items of a Session tree" },
	/** `app.ping`, and `scopes` in the hello result. */
	connectionGrants: { minor: 5, label: "connection grants and ping" },
} as const satisfies Record<string, { readonly minor: number; readonly label: string }>;

export type ProtocolFeature = keyof typeof PROTOCOL_FEATURES;

/** Whether the peer whose hello reported `hello` implements `feature`; an absent minor is zero. */
export function peerSupports(
	hello: { readonly minor?: number },
	feature: ProtocolFeature,
): boolean {
	return (hello.minor ?? 0) >= PROTOCOL_FEATURES[feature].minor;
}
