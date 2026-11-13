import type {
	AssetScope,
	ItemChangeResult,
	ItemInputAnswer,
	OperationMap,
	OperationName,
} from "@repo/protocol";

type ItemOperation = Extract<OperationName, `items.${string}`>;

/** What the item operations need of a client or connection: the typed request. */
export interface ItemRequester {
	request<TOperation extends ItemOperation>(
		op: TOperation,
		input: OperationMap[TOperation]["input"],
	): Promise<OperationMap[TOperation]["result"]>;
}

/**
 * The item operations of one Session. Results are the protocol's: `already_closed`, `invalid` and
 * `not_found` come back as data for the caller to show, and only a failed request rejects. None
 * needs the Session attached except image answers, whose scope names a live target attachment.
 */
export interface SessionItems {
	/** One page of the open items, oldest first; pass `nextCursor` back as `cursor` for the next. */
	list(
		options?: Omit<OperationMap["items.list"]["input"], "sessionId">,
	): Promise<OperationMap["items.list"]["result"]>;
	/** The item, or its recorded outcome once it is closed. */
	get(itemId: string): Promise<OperationMap["items.get"]["result"]>;
	/** Answers by one-based position. Image answers need scope; attached helpers supply their current one. */
	answer(
		itemId: string,
		answers: readonly ItemInputAnswer[],
		comment?: string,
		scope?: AssetScope,
	): Promise<OperationMap["items.answer"]["result"]>;
	/** Closes the item without an answer; answers given so far stay in the outcome. */
	dismiss(itemId: string): Promise<OperationMap["items.dismiss"]["result"]>;
}

/** The item operations of the Session `sessionId` names now, sent through `requester`. */
export function sessionItems(
	requester: ItemRequester,
	sessionId: () => string,
	imageScope?: () => AssetScope,
	changed?: (sessionId: string, itemId: string, result: ItemChangeResult) => void,
): SessionItems {
	const change = async <TOperation extends "items.answer" | "items.dismiss">(
		op: TOperation,
		input: OperationMap[TOperation]["input"],
	) => {
		const result = await requester.request(op, input);
		changed?.(input.sessionId, input.itemId, result);
		return result;
	};
	return {
		list: (options) => requester.request("items.list", { ...options, sessionId: sessionId() }),
		get: (itemId) => requester.request("items.get", { sessionId: sessionId(), itemId }),
		answer: (itemId, answers, comment, scope) => {
			const authority =
				scope ?? (answers.some(({ answer }) => "images" in answer) ? imageScope?.() : undefined);
			return change("items.answer", {
				sessionId: sessionId(),
				itemId,
				answers,
				...(comment === undefined ? {} : { comment }),
				...(authority === undefined ? {} : { scope: authority }),
			});
		},
		dismiss: (itemId) => change("items.dismiss", { sessionId: sessionId(), itemId }),
	};
}
