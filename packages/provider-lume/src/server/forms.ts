import type { ObservedItem } from "@repo/protocol";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { SessionItems } from "@repo/client";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { lumeFormAnswers, lumeFormQuestions } from "./projection.ts";
import type { LumeItemContext, LumeTurn, LumeTurnItems } from "./turn.ts";

const CLOSED = "This lume question has closed.";
const LOST = "T3 Code lost its connection to lume before this question was answered.";

interface PendingForm {
  readonly item: ObservedItem;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  turnItem: OrchestrationV2TurnItem;
}

export interface LumeFormContext extends Pick<LumeItemContext, "driver" | "idAllocator" | "emit"> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "nativeRef">;
  readonly providerSessionId: ProviderSessionId;
}

/** Where a form opens: the thread, and the turn running then, if any. */
export interface LumeFormPlace {
  readonly thread: OrchestrationV2ProviderThread;
  readonly threadId: ThreadId;
  readonly turn: LumeTurn | undefined;
  readonly lastTurnOrdinal: number;
}

/**
 * lume's open question items as T3 user-input requests. An item outlives the turn that opened it:
 * only lume's `item_closed` settles it, so it is not bound to a provider turn, whose end T3 would
 * read as dismissing it.
 */
export function makeLumeForms(context: LumeFormContext) {
  const { driver, idAllocator, emit, items } = context;
  const forms = new Map<RuntimeRequestId, PendingForm>();
  const byItem = (itemId: string) => [...forms.values()].find((form) => form.item.id === itemId);

  /** Publishes an open item as a request; false when it is not a new question. */
  const open = Effect.fn("LumeForms.open")(function* (item: ObservedItem, place: LumeFormPlace) {
    if (item.state !== "open" || byItem(item.id)) return false;
    const questions = lumeFormQuestions(item);
    if (questions.length === 0) return false;
    const { thread, threadId, turn } = place;
    const providerTurnId = null;
    const requestId = yield* idAllocator.allocate
      .runtimeRequest({ driver, nativeRequestId: item.id })
      .pipe(Effect.mapError((cause) => lumeProtocolError("Cannot allocate a lume request", cause)));
    const time = yield* DateTime.now;
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: items.nativeRef(item.id),
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: context.providerSessionId },
      createdAt: time,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: turn?.input.runId ?? null,
      parentNodeId: turn?.input.rootNodeId ?? null,
      rootNodeId: turn?.input.rootNodeId ?? nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: thread.id,
      providerTurnId,
      nativeItemRef: items.nativeRef(item.id),
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: time,
      completedAt: null,
    };
    const base = turn
      ? items.baseItem(turn, `form:${item.id}`, time)
      : {
          threadId,
          runId: null,
          providerThreadId: thread.id,
          providerTurnId: null,
          nativeItemRef: items.nativeRef(item.id),
          parentItemId: null,
          ordinal: (place.lastTurnOrdinal + 1) * 100,
          startedAt: time,
          updatedAt: time,
        };
    const form: PendingForm = {
      item,
      request,
      node,
      turnItem: {
        ...base,
        providerTurnId,
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        nodeId,
        status: "waiting",
        title: item.title.trim() === "" ? null : item.title,
        completedAt: null,
        type: "user_input_request",
        requestId,
        questions: [...questions],
      },
    };
    forms.set(requestId, form);
    yield* emit({ type: "runtime_request.updated", driver, threadId, runtimeRequest: request });
    yield* emit({ type: "node.updated", driver, node });
    yield* emit({ type: "turn_item.updated", driver, turnItem: form.turnItem });
    return true;
  });

  const settle = Effect.fn("LumeForms.settle")(function* (
    form: PendingForm,
    status: "resolved" | "cancelled" | "expired",
    itemStatus: "completed" | "cancelled" | "failed",
    reason: string,
  ) {
    const time = yield* DateTime.now;
    form.request = {
      ...form.request,
      status,
      resolvedAt: time,
      responseCapability: { type: "not_resumable", reason },
    };
    form.node = { ...form.node, status: itemStatus, completedAt: time };
    form.turnItem = { ...form.turnItem, status: itemStatus, completedAt: time, updatedAt: time };
    forms.delete(form.request.id);
    yield* emit({
      type: "runtime_request.updated",
      driver,
      threadId: form.node.threadId,
      runtimeRequest: form.request,
    });
    yield* emit({ type: "node.updated", driver, node: form.node });
    yield* emit({ type: "turn_item.updated", driver, turnItem: form.turnItem });
  });

  /** Settles the request for a closed item; false when T3 showed no such question. */
  const close = Effect.fn("LumeForms.close")(function* (itemId: string, answered: boolean) {
    const form = byItem(itemId);
    if (!form) return false;
    yield* answered
      ? settle(form, "resolved", "completed", CLOSED)
      : settle(form, "cancelled", "cancelled", CLOSED);
    return true;
  });

  /** Expires every request once T3 can no longer answer it; lume keeps the items open. */
  const expire = Effect.fn("LumeForms.expire")(function* () {
    for (const form of forms.values()) yield* settle(form, "expired", "failed", LOST);
  });

  /** Answers or declines the request through the Session's items; lume's close settles it. */
  const respond = Effect.fn("LumeForms.respond")(function* (
    sessionItems: SessionItems,
    args: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput,
  ) {
    const form = forms.get(args.requestId);
    if (!form) return yield* lumeProtocolError("This lume question is no longer open");
    const declined =
      args.answers === undefined || args.decision === "decline" || args.decision === "cancel";
    const answers = declined ? undefined : lumeFormAnswers(form.item, args.answers ?? {});
    if (typeof answers === "string") return yield* lumeProtocolError(answers);
    const result = yield* lumeCall(answers === undefined ? "items.dismiss" : "items.answer", () =>
      answers === undefined
        ? sessionItems.dismiss(form.item.id)
        : sessionItems.answer(form.item.id, answers),
    );
    if (result.result === "invalid")
      return yield* lumeProtocolError(
        result.reasons.map((reason) => reason.message).join(" ") || "lume refused the answer",
      );
    if (result.result === "not_found")
      return yield* lumeProtocolError("lume no longer has this question");
    if (answers !== undefined && args.answers !== undefined)
      form.request = { ...form.request, answers: args.answers };
  });

  return {
    open,
    close,
    expire,
    respond,
    requests: () => [...forms.values()].map((form) => form.request),
    get size() {
      return forms.size;
    },
  };
}

export type LumeForms = ReturnType<typeof makeLumeForms>;
