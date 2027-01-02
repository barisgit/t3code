import type { Json } from "@repo/data";
import type { Session } from "@repo/session-model";
import type { WaitPart } from "@repo/transcript";
import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { LumeLink } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import type { LumeItemContext, LumeTurn, LumeTurnItems } from "./turn.ts";

const LOST = "T3 Code lost its connection to lume before this question was answered.";
const CLOSED = "This lume question has closed.";
const CONFIRM_OPTIONS = [
  { label: "Yes", description: "Yes" },
  { label: "No", description: "No" },
] as const;

/** A question of lume's `ask` tool, as its wait's `meta` carries it. */
type LumeQuestion =
  | {
      readonly type: "choice";
      readonly header: string;
      readonly prompt: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
      readonly multiple?: boolean;
      readonly optional?: boolean;
    }
  | {
      readonly type: "text";
      readonly header: string;
      readonly prompt: string;
      readonly optional?: boolean;
    }
  | {
      readonly type: "confirm";
      readonly header: string;
      readonly prompt: string;
      readonly optional?: boolean;
    };

interface LumeQuestions {
  readonly questions: ReadonlyArray<LumeQuestion>;
  readonly markdown?: string;
}

/** The questions a wait asks, when its `meta` is lume's `{ kind: "questions" }` form. */
function lumeWaitQuestions(meta: Json | undefined): LumeQuestions | undefined {
  if (!Predicate.isObject(meta) || Array.isArray(meta)) return undefined;
  const record = meta as Record<string, unknown>;
  if (record["kind"] !== "questions" || !Array.isArray(record["questions"])) return undefined;
  const questions = record["questions"] as ReadonlyArray<LumeQuestion>;
  const known = questions.every(
    (question) =>
      Predicate.isObject(question) &&
      typeof question.header === "string" &&
      typeof question.prompt === "string" &&
      (question.type === "text" ||
        question.type === "confirm" ||
        (question.type === "choice" && Array.isArray(question.options))),
  );
  if (!known || questions.length === 0) return undefined;
  const markdown = record["markdown"];
  return { questions, ...(typeof markdown === "string" ? { markdown } : {}) };
}

const nonBlank = (value: string | undefined, fallback: string) =>
  value === undefined || value.trim() === "" ? fallback : value;

/** The form as T3 asks it; question ids are the one-based positions lume answers by. */
function lumeUserInputQuestions(form: LumeQuestions): Array<OrchestrationV2UserInputQuestion> {
  return form.questions.map((question, at) => {
    const id = `q${at + 1}`;
    const header = nonBlank(question.header, "Question");
    const prompt = nonBlank(question.prompt, header);
    // T3 has no place for the form's Markdown context, so it leads the first question.
    const text = at === 0 && form.markdown !== undefined ? `${form.markdown}\n\n${prompt}` : prompt;
    const required = question.optional !== true;
    if (question.type === "text")
      return { id, header, question: text, options: [], allowCustomAnswer: true, required };
    if (question.type === "confirm")
      return {
        id,
        header,
        question: text,
        options: [...CONFIRM_OPTIONS],
        allowCustomAnswer: false,
        required,
      };
    return {
      id,
      header,
      question: text,
      options: question.options.map((option) => ({
        label: nonBlank(option.label, "Option"),
        description: nonBlank(option.description, nonBlank(option.label, "Option")),
      })),
      multiSelect: question.multiple === true,
      // Every lume choice also takes Other with free text.
      allowCustomAnswer: true,
      required,
    };
  });
}

/** The form with the agent that asks it named first: its question shows outside its own thread. */
const askedBy = (form: LumeQuestions, title: string): LumeQuestions => ({
  ...form,
  markdown: [`${title} asks:`, ...(form.markdown === undefined ? [] : [form.markdown])].join(
    "\n\n",
  ),
});

const answerValues = (value: unknown): ReadonlyArray<string> | undefined => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  return undefined;
};

/**
 * T3's answers keyed by question id as the value lume's wait takes: `{ answers }` keyed by
 * one-based position. Unanswered optional questions are left out; an answer the question cannot
 * take is an error to show.
 */
function lumeWaitAnswer(form: LumeQuestions, answers: ProviderUserInputAnswers): Json | string {
  const result: Record<string, Json> = {};
  for (const [at, question] of form.questions.entries()) {
    const position = at + 1;
    const values = answerValues(answers[`q${position}`])?.filter((value) => value.trim() !== "");
    if (values === undefined || values.length === 0) {
      if (question.optional === true) continue;
      return `Question ${position} needs an answer.`;
    }
    if (question.type === "text") {
      result[String(position)] = { text: values.join("\n") };
    } else if (question.type === "confirm") {
      const confirmed = values[0] === "Yes" ? true : values[0] === "No" ? false : undefined;
      if (confirmed === undefined) return `Question ${position} takes Yes or No.`;
      result[String(position)] = { confirmed };
    } else {
      const selected = values.map((value) =>
        question.options.findIndex((option) => option.label.trim() === value.trim()),
      );
      result[String(position)] =
        selected.every((index) => index >= 0) && (question.multiple === true || values.length === 1)
          ? { selected }
          : { other: values.join("\n") };
    }
  }
  if (Object.keys(result).length === 0) return "Answer at least one question.";
  return { answers: result };
}

/** What an answer needs of the Session that asked. */
type WaitSession = Pick<Session, "complete" | "cancelCall">;

interface PendingQuestion {
  readonly part: WaitPart;
  /** The child Session that asked it; absent when the thread's own Session did. */
  readonly child: string | undefined;
  readonly form: LumeQuestions;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  turnItem: OrchestrationV2TurnItem;
  /** Whether a T3 turn shows the run that asked it, and so places it in transcript order. */
  placed: boolean;
}

interface LumeWaitsContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit" | "sessionId"
> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "nativeRef">;
  readonly link: LumeLink;
  readonly providerSessionId: ProviderSessionId;
  readonly thread: () => OrchestrationV2ProviderThread | undefined;
}

/** Where a question opens: its app thread, and the T3 turn showing the run that asked it. */
interface LumeWaitPlace {
  readonly threadId: ThreadId;
  readonly turn: LumeTurn | undefined;
  /** The child Session that asks it, by the title T3 shows it under. */
  readonly child?: { readonly sessionId: string; readonly title: string };
}

/** Whether a wait still waits for its answer. */
export const isOpenLumeWait = (part: WaitPart) =>
  part.status === "waiting" && part.phase?.state !== "closed";

/**
 * The questions lume's runs ask (waits whose `meta` is a questions form) as T3 user-input
 * requests, answered with `complete` and declined by cancelling the wait's Call. A question
 * outlives the turn that asked it, so its request is bound to no provider turn, whose end T3 would
 * read as dismissing it. Waits of other schemas are not shown.
 */
export function makeLumeWaits(context: LumeWaitsContext) {
  const { driver, idAllocator, emit, items } = context;
  const pending = new Map<RuntimeRequestId, PendingQuestion>();
  /** By the Call's identity: a Call's id is unique only in its Session. */
  const byCall = new Map<string, PendingQuestion>();
  const unshown = new Set<string>();

  /**
   * The request a wait is shown as, derived from its Call so that a T3 process that attaches to
   * the Session again shows a still-open question as the same request, instead of a second one
   * beside the copy T3 kept across its restart. Shaped like provider-core's allocated ids.
   */
  const requestIdOf = (part: WaitPart, child: string | undefined) =>
    RuntimeRequestId.make(
      ["runtime-request", "provider", driver, "native-request", requestIdentity(part, child)]
        .map(encodeURIComponent)
        .join(":"),
    );
  const requestIdentity = (part: WaitPart, child: string | undefined) =>
    `${context.instanceId}:${child ?? context.sessionId()}:${part.id}`;

  const open = Effect.fnUntraced(function* (
    part: WaitPart,
    form: LumeQuestions,
    place: LumeWaitPlace,
  ) {
    const thread = context.thread();
    if (!thread) return;
    const requestId = requestIdOf(part, place.child?.sessionId);
    const nativeRef = items.nativeRef(
      place.child === undefined ? part.id : `${place.child.sessionId}:${part.id}`,
    );
    const time = yield* DateTime.now;
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const { threadId, turn } = place;
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: nativeRef,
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
      providerTurnId: null,
      nativeItemRef: nativeRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: time,
      completedAt: null,
    };
    const base = turn
      ? items.baseItem(turn, `wait:${part.id}`, time)
      : {
          threadId,
          runId: null,
          providerThreadId: thread.id,
          nativeItemRef: nativeRef,
          parentItemId: null,
          ordinal: ((thread.lastRunOrdinal ?? 0) + 1) * 100,
          startedAt: time,
          updatedAt: time,
        };
    const title = part.title ?? part.wait?.title;
    const question: PendingQuestion = {
      part,
      child: place.child?.sessionId,
      form,
      request,
      node,
      turnItem: {
        ...base,
        providerTurnId: null,
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        nodeId,
        status: "waiting",
        title: title === undefined || title.trim() === "" ? null : title,
        completedAt: null,
        type: "user_input_request",
        requestId,
        questions: lumeUserInputQuestions(place.child ? askedBy(form, place.child.title) : form),
      },
      placed: turn !== undefined,
    };
    pending.set(requestId, question);
    byCall.set(requestIdentity(part, question.child), question);
    yield* emit({ type: "runtime_request.updated", driver, threadId, runtimeRequest: request });
    yield* emit({ type: "node.updated", driver, node });
    yield* emit({ type: "turn_item.updated", driver, turnItem: question.turnItem });
  });

  const settle = Effect.fnUntraced(function* (
    question: PendingQuestion,
    status: "resolved" | "cancelled" | "expired",
    reason: string,
  ) {
    const time = yield* DateTime.now;
    const itemStatus =
      status === "resolved" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
    question.request = {
      ...question.request,
      status,
      resolvedAt: time,
      responseCapability: { type: "not_resumable", reason },
    };
    question.node = { ...question.node, status: itemStatus, completedAt: time };
    question.turnItem = {
      ...question.turnItem,
      status: itemStatus,
      completedAt: time,
      updatedAt: time,
    };
    pending.delete(question.request.id);
    byCall.delete(requestIdentity(question.part, question.child));
    yield* emit({
      type: "runtime_request.updated",
      driver,
      threadId: question.node.threadId,
      runtimeRequest: question.request,
    });
    yield* emit({ type: "node.updated", driver, node: question.node });
    yield* emit({ type: "turn_item.updated", driver, turnItem: question.turnItem });
  });

  /**
   * Moves a question asked before any T3 turn showed its run into the turn that adopts the run,
   * where the turn's projection reaches it: after what the run showed before asking.
   */
  const adopt = Effect.fnUntraced(function* (question: PendingQuestion, turn: LumeTurn) {
    const time = yield* DateTime.now;
    const base = items.baseItem(turn, `wait:${question.part.id}`, time);
    question.placed = true;
    question.node = {
      ...question.node,
      runId: turn.input.runId,
      parentNodeId: turn.input.rootNodeId,
      rootNodeId: turn.input.rootNodeId,
    };
    question.turnItem = {
      ...question.turnItem,
      threadId: base.threadId,
      runId: base.runId,
      ordinal: base.ordinal,
      updatedAt: time,
    };
    yield* emit({ type: "node.updated", driver, node: question.node });
    yield* emit({ type: "turn_item.updated", driver, turnItem: question.turnItem });
  });

  /** Opens a request for a new open question, and settles one whose wait was answered or closed. */
  const apply = Effect.fnUntraced(function* (part: WaitPart, place: LumeWaitPlace) {
    const identity = requestIdentity(part, place.child?.sessionId);
    const shown = byCall.get(identity);
    const isOpen = isOpenLumeWait(part);
    const answered = part.phase?.state === "answered" || part.status === "done";
    if (shown) {
      if (answered) yield* settle(shown, "resolved", CLOSED);
      else if (!isOpen) yield* settle(shown, "cancelled", CLOSED);
      else if (!shown.placed && place.turn !== undefined) yield* adopt(shown, place.turn);
      return;
    }
    if (!isOpen || answered || part.wait === undefined) return;
    const form = lumeWaitQuestions(part.wait.meta);
    if (form !== undefined) return yield* open(part, form, place);
    if (unshown.has(identity)) return;
    unshown.add(identity);
    yield* Effect.logInfo("T3 Code does not show this lume wait", {
      call: part.id,
      title: part.title ?? part.wait.title,
    });
  });

  /**
   * Expires every request, or those of one child, once T3 can no longer answer them; lume keeps
   * the waits open.
   */
  const expire = Effect.fnUntraced(function* (child?: string) {
    // Deleting the visited entry leaves a Map's iteration intact.
    for (const question of pending.values())
      if (child === undefined || question.child === child) yield* settle(question, "expired", LOST);
  });

  /** Answers the wait with `complete`, or declines it by cancelling its Call; lume settles it. */
  const respond = Effect.fn("LumeWaits.respond")(function* (
    session: () => Promise<WaitSession>,
    args: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
  ) {
    const question = pending.get(args.requestId);
    if (!question || question.part.wait === undefined)
      return yield* lumeProtocolError("This lume question is no longer open");
    const waitId = question.part.wait.id;
    const { child } = question;
    /** Runs one request on the Session that asked. */
    const ask = <A>(operation: string, run: (asker: WaitSession) => Promise<A>) =>
      lumeCall(operation, async () => {
        if (child === undefined) return run(await session());
        const asker = await (await context.link.client()).sessions.get(child);
        try {
          return await run(asker);
        } finally {
          await asker.close();
        }
      });
    if (args.answers === undefined || args.decision === "decline" || args.decision === "cancel") {
      // A questions wait takes no decline value; cancelling its Call is how it is dismissed.
      yield* ask("session.cancelCall", (asker) =>
        asker.cancelCall(question.part.id, "The user dismissed the question."),
      );
      return;
    }
    const value = lumeWaitAnswer(question.form, args.answers);
    if (typeof value === "string") return yield* lumeProtocolError(value);
    const result = yield* ask("session.complete", (asker) => asker.complete(waitId, value));
    if (result === "invalid-value") return yield* lumeProtocolError("lume refused the answer");
    if (result === "no-such-wait")
      return yield* lumeProtocolError("lume no longer has this question");
    question.request = { ...question.request, answers: args.answers };
  });

  return { apply, expire, respond };
}

export type LumeWaits = ReturnType<typeof makeLumeWaits>;
