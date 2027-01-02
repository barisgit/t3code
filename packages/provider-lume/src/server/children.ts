import { completeTranscript, type SessionWatch } from "@repo/session-client";
import type { Selection } from "@repo/session-model";
import { transcript, type TranscriptView, transcriptView, type ToolPart } from "@repo/transcript";
import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";

import type {
  ProviderAdapterKnownChild,
  ProviderAdapterSubagentOutcome,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import type { LumeLink } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { pickerFacts } from "./liveSelection.ts";
import { lumeInputRows, lumeTurnOutcome } from "./projection.ts";
import {
  type LumeItemContext,
  type LumeRun,
  type LumeTurn,
  type LumeItemTurn,
  type LumeTurnItems,
  makeLumeTurnItems,
} from "./turn.ts";
import { isOpenLumeWait, type LumeWaits } from "./waits.ts";

/** How often lume is asked again about a child before T3 goes by the child's live window alone. */
const RETRIES = 2;
const RETRY_DELAY = "2 seconds";

/** The turn whose tool Call started a child, and the thread and Session that turn belongs to. */
export interface LumeChildParent {
  readonly turn: LumeItemTurn;
  readonly appThread: OrchestrationV2AppThread;
  /** The child Session the turn is of; absent for the thread's own Session. */
  readonly sessionId?: string;
}

/** The fields of a selection the host resolved that T3 shows. */
type ResolvedFacts = Pick<Selection, "model" | "thinking" | "role" | "harness" | "preset">;

const sameFacts = (a: ResolvedFacts, b: ResolvedFacts) =>
  a.model === b.model &&
  a.thinking === b.thinking &&
  a.role === b.role &&
  a.harness === b.harness &&
  a.preset === b.preset;

type SubagentCard = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

/**
 * Where a child's card stands in its parent thread. It keeps its ids for good, and moves to the
 * run that continues the child.
 */
type LumeChildCard = Pick<
  SubagentCard,
  "id" | "threadId" | "runId" | "providerThreadId" | "providerTurnId" | "parentItemId" | "ordinal"
> & { readonly nodeId: NodeId; readonly parentNodeId: NodeId };

interface LumeChild {
  readonly sessionId: string;
  /** The child Session that started it; absent when the thread's own Session did. */
  readonly callerId: string | undefined;
  /** What its caller names it by, when the tool Call that started it says so. */
  readonly key: string | undefined;
  card: LumeChildCard;
  readonly childThreadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly title: string;
  startedAt: DateTime.Utc;
  watch: SessionWatch<TranscriptView>;
  /** Projects the child's own turns into its thread, as a T3 turn's items are projected. */
  readonly items: LumeTurnItems<LumeItemTurn>;
  /** Each transcript turn of the child as its thread shows it, by inbox item. */
  readonly turns: Map<string, LumeItemTurn>;
  /** Its waits that are open, by Call id. */
  readonly waits: Set<string>;
  /** Whether T3 may show it otherwise than it stands: it was followed again after T3 was away. */
  stale: boolean;
  /** Whether its watch was given back, once it settled or its feed failed. */
  released: boolean;
  /** The turn that continued it, to which its card moves if that brought new work. */
  continuedBy: LumeItemTurn | undefined;
  /** When the Call that continued it started, on lume's clock. */
  continuedAt: string | undefined;
  /** A turn that continued it while it was followed: its end may have been read before that. */
  readAgainFor: LumeItemTurn | undefined;
  /** How often lume was asked about it again, and whether the next time is still to come. */
  retries: number;
  retryDue: boolean;
  /** What the host resolved the child to run, once known; never its parent's. */
  selected: ResolvedFacts | undefined;
  /** The child's transcript as last projected. */
  view: TranscriptView | undefined;
  prompt: string;
  result: string | null;
  status: OrchestrationV2TurnItemStatus;
  completedAt: DateTime.Utc | null;
}

interface LumeChildContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit" | "output"
> {
  readonly items: Pick<LumeTurnItems, "baseItem" | "link" | "nativeRef">;
  readonly link: LumeLink;
  /** Holds the timers that ask lume about a child again. */
  readonly scope: Scope.Scope;
  /** Shows the children's questions: T3 takes answers on the thread itself, not on a child's. */
  readonly waits: Pick<LumeWaits, "apply" | "expire">;
  readonly threadId: () => ThreadId;
  /** The thread's own lume Session. */
  readonly sessionId: () => string;
  /** Called after a child's transcript changed. */
  readonly onChange: () => void;
  /** Whether `runId` is a run T3 ended before this session took the thread: see `showCut`. */
  readonly isCut: (runId: RunId | null) => boolean;
  /** Called when a child starts or settles, which changes the thread's background work. */
  readonly settled: () => Effect.Effect<void>;
}

/** The prompt a tool that starts an agent was given, from its input's usual fields. */
const stringOf = (input: unknown, keys: ReadonlyArray<string>) => {
  if (!Predicate.isObject(input)) return "";
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
};

/** The entries of a Call that takes several requests in `run`, each to start or message an agent. */
const runEntries = (part: ToolPart): ReadonlyArray<unknown> | undefined => {
  const input = part.input;
  const run = Predicate.isObject(input) ? (input as Record<string, unknown>)["run"] : undefined;
  return Array.isArray(run) ? run : undefined;
};

/** The agent a `run` entry messages; blank for one that starts an agent. */
const recipient = (entry: unknown) => stringOf(entry, ["to"]);

/** The `to` that names the Session that started the calling one. */
const PARENT = "$parent";

/**
 * What a Session names the agent by that entry `index` of its tool Call started: the Call's run,
 * round and id, then the entry's position. Undefined for a Call id of another form.
 */
const childKey = (part: ToolPart, index: number) => {
  const place = /^(\d+)\/tool\/(?:(\d+)\/)?(.+)$/su.exec(part.id);
  if (place === null) return undefined;
  const [, item, round = "", callId = ""] = place;
  // An agent of an agent is named by a path of keys, so the kernel escapes the separator.
  const escaped = callId.replaceAll("%", "%25").replaceAll("/", "%2F");
  return `${item}.${round}.${escaped}.${index + 1}`;
};

/**
 * What the tool Call `part` asked of child `childId`: a tool that starts several agents takes one
 * entry of `run` per child, in the order it starts them; otherwise the input itself.
 */
const childRequest = (part: ToolPart, childId: string) => {
  const entries = runEntries(part);
  const starts = [...(entries ?? []).entries()].filter(([, entry]) => recipient(entry) === "");
  const [index, entry] =
    entries === undefined
      ? [0, part.input]
      : (starts[(part.children ?? []).indexOf(childId)] ?? [undefined, undefined]);
  return {
    prompt: stringOf(entry, ["prompt", "task", "objective", "message"]),
    label: stringOf(entry, ["label"]),
    key: index === undefined ? undefined : childKey(part, index),
  };
};

const TERMINAL = {
  completed: "completed",
  interrupted: "interrupted",
  cancelled: "cancelled",
  failed: "failed",
} as const satisfies Record<string, OrchestrationV2TurnItemStatus>;

/** A child's runs in transcript order: each turn's own, then those that carried its late results. */
function* childRuns(view: TranscriptView) {
  for (const turn of view.turns) {
    if (turn.state === "pending") continue;
    yield turn;
    yield* turn.linked;
  }
}

/** Whether a run released a Call that still runs and whose result it is to get. */
const awaitsCall = (run: LumeRun) =>
  [...run.parts].some(
    (part) =>
      part.kind === "tool" &&
      part.yielded === true &&
      part.detached !== true &&
      (part.status === "running" || part.status === "waiting"),
  );

/**
 * Whether a child still works on its task. A run that ended may only have paused for a Call it
 * released: the Session's own status says so, and without one the Calls do.
 */
function childWorks(view: TranscriptView, runs: ReadonlyArray<LumeRun>) {
  if (runs.length === 0 || [...view.turns].some((turn) => turn.state === "pending")) return true;
  if (runs.some((run) => lumeTurnOutcome(run) === undefined)) return true;
  return view.status === undefined ? runs.some(awaitsCall) : view.status !== "idle";
}

/** What a child's transcript says of it: its latest task, and how its latest run stands. */
function childState(view: TranscriptView) {
  let prompt = "";
  for (const turn of view.turns)
    prompt = lumeInputRows(turn).find((row) => row.kind === "task")?.text ?? prompt;
  const runs = [...childRuns(view)];
  // A result an older turn waited for can arrive after a newer turn ended.
  const last = runs
    .filter((run) => !("kind" in run) || run.kind === "input")
    .reduce<LumeRun | undefined>(
      (latest, run) => ((run.startedAt ?? "") >= (latest?.startedAt ?? "") ? run : latest),
      undefined,
    );
  const outcome = last === undefined ? undefined : lumeTurnOutcome(last);
  if (last === undefined || outcome === undefined || childWorks(view, runs))
    return { prompt, status: "running" as const, result: null };
  const text = [...last.parts].flatMap((part) => (part.kind === "text" ? [part.text] : []));
  return {
    prompt,
    status: TERMINAL[outcome.status],
    result: outcome.status === "failed" ? outcome.message : text.join(""),
  };
}

/**
 * The child Sessions a run's tool Calls start, each a subagent of the T3 turn that started it and a
 * thread of its own, read from its transcript; a child's children nest the same way. A working one
 * keeps its T3 run open. A finished one is not followed: the Call that continues it brings it back.
 */
export function makeLumeChildren(context: LumeChildContext) {
  const { driver, idAllocator, emit, items } = context;
  const children = new Map<string, LumeChild>();
  /** The children T3 showed before this session took the thread, by child Session. */
  const known = new Map<string, ProviderAdapterKnownChild>();

  const selectionOf = (selected: ResolvedFacts): ModelSelection =>
    pickerFacts(context.instanceId, selected, false, false, false).resolved;

  /** What the host resolved child `sessionId` to run; unknown when it cannot say. */
  const resolvedFor = (sessionId: string) =>
    lumeCall("session.running", async () => {
      const observer = await (await context.link.client()).sessions.observe(sessionId);
      try {
        return await observer.running();
      } finally {
        await observer.close();
      }
    }).pipe(Effect.orElseSucceed(() => undefined));

  const publishRoot = (child: LumeChild, time: DateTime.Utc) =>
    emit({
      type: "node.updated",
      driver,
      node: {
        id: child.rootNodeId,
        threadId: child.childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: child.rootNodeId,
        kind: "root_turn",
        status: child.status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: items.nativeRef(child.sessionId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: child.startedAt,
        completedAt: isOrchestrationV2WorkActive(child.status) ? null : time,
      },
    });

  const publish = Effect.fnUntraced(function* (child: LumeChild) {
    const time = yield* DateTime.now;
    const { card } = child;
    const ref = items.nativeRef(child.sessionId);
    // The card's end is the last write: a write lost after it would leave the card ended over a
    // running thread, which no resume revisits. Lost before it, the open card is followed again.
    // A working card comes first instead: the run it names takes the thread's writes from then on.
    const works = isOrchestrationV2WorkActive(child.status);
    if (!works) yield* publishRoot(child, time);
    yield* emit({
      type: "subagent.updated",
      driver,
      subagent: {
        id: card.nodeId,
        threadId: card.threadId,
        runId: card.runId,
        parentNodeId: card.parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId: context.instanceId,
        providerThreadId: card.providerThreadId,
        childThreadId: child.childThreadId,
        nativeTaskRef: ref,
        // lume runs a child Session on its host, whether or not T3 follows it.
        durable: true,
        prompt: child.prompt,
        title: child.title,
        model: child.selected?.model ?? null,
        ...(child.selected ? { modelSelection: selectionOf(child.selected) } : {}),
        status: child.status,
        result: child.result,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
        updatedAt: time,
      },
    });
    yield* emit({
      type: "node.updated",
      driver,
      node: {
        id: card.nodeId,
        threadId: card.threadId,
        runId: card.runId,
        parentNodeId: card.parentNodeId,
        rootNodeId: card.parentNodeId,
        kind: "subagent",
        status: child.status,
        countsForRun: false,
        providerThreadId: card.providerThreadId,
        providerTurnId: card.providerTurnId,
        nativeItemRef: ref,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: card.id,
        nodeId: card.nodeId,
        threadId: card.threadId,
        runId: card.runId,
        providerThreadId: card.providerThreadId,
        providerTurnId: card.providerTurnId,
        nativeItemRef: ref,
        parentItemId: card.parentItemId,
        ordinal: card.ordinal,
        updatedAt: time,
        type: "subagent",
        status: child.status,
        title: child.title,
        startedAt: child.startedAt,
        completedAt: child.completedAt,
        subagentId: card.nodeId,
        origin: "provider_native",
        driver,
        providerInstanceId: context.instanceId,
        childThreadId: child.childThreadId,
        durable: true,
        prompt: child.prompt,
        result: child.result,
      },
    });
    if (works) yield* publishRoot(child, time);
  });

  const open = (sessionId: string, from?: ReturnType<LumeChild["watch"]["snapshot"]>) =>
    context.link.link
      .session(sessionId)
      .watch(transcript, transcriptView(), from === undefined ? {} : { from });

  /** Follows child Session `sessionId`, whose card stands at `card`, from its live window. */
  const follow = (spec: {
    readonly sessionId: string;
    readonly callerId?: string | undefined;
    readonly key?: string | undefined;
    readonly card: LumeChildCard;
    readonly childThreadId: ThreadId;
    readonly appThread: OrchestrationV2AppThread;
    readonly selected: ResolvedFacts | undefined;
    readonly title: string;
    readonly prompt: string;
    readonly result: string | null;
    readonly startedAt: DateTime.Utc;
    readonly stale: boolean;
    /** Set for a child that had finished. */
    readonly ended?: {
      readonly status: OrchestrationV2TurnItemStatus;
      readonly completedAt: DateTime.Utc | null;
    };
  }) => {
    const childItems = makeLumeTurnItems<LumeItemTurn>({
      driver,
      instanceId: context.instanceId,
      idAllocator,
      emit,
      output: context.output,
      sessionId: () => spec.sessionId,
      threadOf,
      showChildren: (turn, part) =>
        show({ turn, appThread: spec.appThread, sessionId: spec.sessionId }, part),
      wait: (_, part) => {
        if (isOpenLumeWait(part)) child.waits.add(part.id);
        else child.waits.delete(part.id);
        return context.waits.apply(part, {
          threadId: context.threadId(),
          turn: undefined,
          child: { sessionId: spec.sessionId, title: spec.title },
        });
      },
    });
    const child: LumeChild = {
      sessionId: spec.sessionId,
      callerId: spec.callerId,
      key: spec.key,
      card: spec.card,
      childThreadId: spec.childThreadId,
      rootNodeId: idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: `${context.instanceId}:child:${spec.sessionId}:thread-root`,
      }),
      title: spec.title,
      startedAt: spec.startedAt,
      watch: open(spec.sessionId),
      items: childItems,
      turns: new Map(),
      waits: new Set(),
      stale: spec.stale,
      released: false,
      continuedBy: undefined,
      continuedAt: undefined,
      readAgainFor: undefined,
      retries: 0,
      retryDue: false,
      selected: spec.selected,
      view: undefined,
      prompt: spec.prompt,
      result: spec.result,
      status: spec.ended?.status ?? "running",
      completedAt: spec.ended?.completedAt ?? null,
    };
    children.set(spec.sessionId, child);
    return child;
  };

  /** The thread that shows Session `sessionId`: the thread's own, or an agent's below it. */
  const threadOf = (sessionId: string): ThreadId | undefined =>
    sessionId === context.sessionId()
      ? context.threadId()
      : (children.get(sessionId)?.childThreadId ??
        known.get(sessionId)?.subagent.childThreadId ??
        undefined);

  /** Links the messages already shown of `sessionId`, which a thread shows from now on. */
  const link = Effect.fnUntraced(function* (sessionId: string) {
    yield* items.link(sessionId);
    for (const child of children.values()) yield* child.items.link(sessionId);
  });

  const listen = (child: LumeChild) => {
    child.watch.subscribe(context.onChange);
    child.watch.feed.subscribe(context.onChange);
  };

  /** The child `to` names in Session `callerId`: a key, or a path of keys to an agent's agent. */
  const named = (callerId: string | undefined, to: string) => {
    let child: LumeChild | undefined;
    for (const key of to.split("/")) {
      const caller: string | undefined = child === undefined ? callerId : child.sessionId;
      child = [...children.values()].find(
        (candidate) => candidate.callerId === caller && candidate.key === key,
      );
      if (child === undefined) return undefined;
    }
    return child;
  };

  /** Reads on from where a finished child was left, to show what `turn` continued it with. */
  const followAgain = (child: LumeChild, turn: LumeItemTurn, at: string | undefined) => {
    child.continuedAt = at;
    if (!child.released) {
      child.readAgainFor = turn;
      return;
    }
    child.readAgainFor = undefined;
    child.continuedBy = turn;
    child.released = false;
    child.watch = open(child.sessionId, child.watch.snapshot());
    listen(child);
  };

  /** Shows the children the tool Call `part` of `parent`'s run started, and those it continued. */
  const show = Effect.fnUntraced(function* (
    parent: LumeChildParent,
    part: ToolPart,
  ): Effect.fn.Return<void> {
    for (const childId of part.children ?? [])
      if (!children.has(childId) && !known.has(childId)) yield* start(parent, part, childId);
    // The Call ends once each message is in its agent's Session, so a read from then on finds it.
    if (part.status === "running" || part.status === "waiting") return;
    const messaged = (runEntries(part) ?? [])
      .map(recipient)
      .filter((to) => to !== "" && to !== PARENT)
      .map((to) => named(parent.sessionId, to));
    // Any child can be one T3 has no key of, such as one it followed again after a restart.
    const continued = messaged.includes(undefined) ? [...children.values()] : messaged;
    for (const child of new Set(continued))
      if (child !== undefined) followAgain(child, parent.turn, part.startedAt);
    if (!messaged.includes(undefined)) return;
    for (const finished of known.values()) {
      if (finished.finished !== true) continue;
      const child = yield* followKnown(finished, "continue");
      if (child === undefined) continue;
      child.continuedBy = parent.turn;
      child.continuedAt = part.startedAt;
      listen(child);
    }
  });

  /** Shows a child Session the tool Call `part` of `parent`'s run started. */
  const start = Effect.fnUntraced(function* (
    parent: LumeChildParent,
    part: ToolPart,
    childId: string,
  ): Effect.fn.Return<void> {
    const turn = parent.turn;
    const time = yield* DateTime.now;
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver,
      providerInstanceId: context.instanceId,
      nativeThreadId: childId,
    });
    const { prompt, label, key } = childRequest(part, childId);
    const title = subagentThreadTitle({
      parentTitle: parent.appThread.title,
      prompt,
      title: label === "" ? null : label,
      ordinal: children.size + 1,
    });
    const base = items.baseItem(turn, `tool:${part.id}:child:${childId}`, time);
    const selected = yield* resolvedFor(childId);
    const appThread = makeSubagentChildThread({
      parentThread: parent.appThread,
      childThreadId,
      parentNodeId: base.nodeId,
      activeProviderThreadId: null,
      providerInstanceId: context.instanceId,
      // Without the host's answer the child runs what its host resolves: Auto, not its parent.
      modelSelection: selected
        ? selectionOf(selected)
        : { instanceId: context.instanceId, model: "default" },
      title,
      now: time,
      createdBy: "agent",
      creationSource: "provider",
    });
    const child = follow({
      sessionId: childId,
      callerId: parent.sessionId,
      key,
      card: { ...base, parentNodeId: turn.place.rootNodeId },
      childThreadId,
      appThread,
      selected,
      title,
      prompt,
      result: null,
      startedAt: time,
      stale: false,
    });
    yield* emit({
      type: "app_thread.created",
      driver,
      appThread,
      ...(turn.place.runId === null ? {} : { runId: turn.place.runId }),
      ...(context.isCut(turn.place.runId) ? { sessionScoped: true } : {}),
    });
    yield* publish(child);
    yield* link(childId);
    yield* context.settled();
    listen(child);
    yield* project(child);
  });

  /**
   * Follows a durable child T3 showed before, under its card's ids, from what its Session shows
   * now. Undefined for one it follows already, or that is not a child of this instance.
   */
  const followKnown = Effect.fnUntraced(function* (
    { parentThread, subagent, card, finished, threadMissing }: ProviderAdapterKnownChild,
    reason: "resume" | "continue" | "lost",
  ) {
    const childId = subagent.nativeTaskRef?.nativeId;
    if (
      childId === undefined ||
      childId === null ||
      children.has(childId) ||
      subagent.durable !== true ||
      subagent.origin !== "provider_native" ||
      subagent.driver !== driver ||
      subagent.providerInstanceId !== context.instanceId ||
      subagent.childThreadId === null ||
      card.subagentId !== subagent.id ||
      card.threadId !== subagent.threadId ||
      card.runId !== subagent.runId
    )
      return undefined;
    const startedAt = subagent.startedAt ?? (yield* DateTime.now);
    const title = subagent.title ?? card.title ?? "";
    const appThread = makeSubagentChildThread({
      parentThread,
      childThreadId: subagent.childThreadId,
      parentNodeId: subagent.id,
      activeProviderThreadId: null,
      providerInstanceId: context.instanceId,
      modelSelection: subagent.modelSelection ?? parentThread.modelSelection,
      title,
      now: startedAt,
      createdBy: "agent",
      creationSource: "provider",
    });
    // Older runs stored the card and the child's content but missed its creation event.
    // Restore only the thread, without replaying a finished Session over that content.
    if (reason === "resume" && threadMissing) {
      yield* emit({
        type: "app_thread.created",
        driver,
        appThread,
        sessionScoped: true,
        createOnly: true,
      });
      return undefined;
    }
    return follow({
      sessionId: childId,
      card: {
        id: card.id,
        nodeId: subagent.id,
        threadId: subagent.threadId,
        runId: subagent.runId,
        parentNodeId: subagent.parentNodeId,
        providerThreadId: subagent.providerThreadId,
        providerTurnId: card.providerTurnId,
        parentItemId: card.parentItemId,
        ordinal: card.ordinal,
      },
      childThreadId: subagent.childThreadId,
      appThread,
      selected: yield* resolvedFor(childId),
      title,
      prompt: subagent.prompt,
      result: subagent.result,
      startedAt,
      stale: finished !== true,
      ...(finished === true
        ? { ended: { status: card.status, completedAt: subagent.completedAt } }
        : {}),
    });
  });

  /** Takes the children T3 showed before, ahead of the projection that finds them started. */
  const expect = (shown: ReadonlyArray<ProviderAdapterKnownChild>) => {
    for (const child of shown) {
      const childId = child.subagent.nativeTaskRef?.nativeId;
      if (childId != null) known.set(childId, child);
    }
  };

  /**
   * Follows again the expected children T3 still shows open. A child that ended while T3 was away
   * settles its card; one that had finished waits for the Call that continues it.
   */
  const resume = Effect.fnUntraced(function* () {
    const resumed: Array<LumeChild> = [];
    for (const child of known.values()) {
      if (child.finished && !child.threadMissing) continue;
      const followed = yield* followKnown(child, "resume");
      if (followed !== undefined) resumed.push(followed);
    }
    if (resumed.length === 0) return;
    yield* context.settled();
    for (const child of resumed) {
      listen(child);
      yield* project(child);
    }
  });

  /** Ends the expected children T3 still shows open: lume no longer has the Session they were of. */
  const lose = Effect.fnUntraced(function* () {
    for (const child of known.values()) {
      if (child.finished === true) continue;
      const lost = yield* followKnown(child, "lost");
      if (lost === undefined) continue;
      lost.status = "interrupted";
      lost.completedAt = yield* DateTime.now;
      yield* publish(lost);
      yield* release(lost);
    }
  });

  /** Stops following a child: T3 shows it as it last stood, with nothing left running. */
  const release = Effect.fnUntraced(function* (child: LumeChild) {
    child.released = true;
    child.waits.clear();
    yield* context.waits.expire(child.sessionId);
    for (const turn of child.turns.values()) yield* child.items.abandon(turn, child.status);
    yield* Effect.promise(() => child.watch.close().catch(() => undefined));
    if (child.readAgainFor !== undefined) followAgain(child, child.readAgainFor, child.continuedAt);
    yield* context.settled();
  });

  /** A linked result starts no new input, but its run can join steers of its own. */
  const projectTurns = Effect.fnUntraced(function* (child: LumeChild, view: TranscriptView) {
    for (const transcriptTurn of childRuns(view)) {
      let turn = child.turns.get(transcriptTurn.item);
      if (turn === undefined) {
        const ordinal = (child.turns.size + 1) * 100;
        turn = {
          key: transcriptTurn.item,
          place: {
            threadId: child.childThreadId,
            senderThreadId: child.card.threadId,
            runId: null,
            rootNodeId: child.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
          },
          ordinals: new Map(),
          started: new Map(),
          shown: new Map(),
          open: new Map(),
          background: new Map(),
          view: undefined,
          nextOrdinal: ordinal,
        };
        child.turns.set(transcriptTurn.item, turn);
        if ("input" in transcriptTurn) yield* child.items.input(turn, transcriptTurn);
      }
      yield* child.items.project(turn, transcriptTurn);
      const outcome = lumeTurnOutcome(transcriptTurn);
      if (outcome !== undefined) yield* child.items.settle(turn, TERMINAL[outcome.status]);
    }
  });

  /** Projects a child again after a while; false once that was done often enough. */
  const retryLater = Effect.fnUntraced(function* (child: LumeChild) {
    if (child.retryDue) return true;
    if (child.retries >= RETRIES) return false;
    child.retries += 1;
    child.retryDue = true;
    yield* Effect.sleep(RETRY_DELAY).pipe(
      Effect.andThen(
        Effect.sync(() => {
          child.retryDue = false;
          child.view = undefined;
          context.onChange();
        }),
      ),
      Effect.forkIn(context.scope),
    );
    return true;
  });

  /**
   * Whether an idle child is done. Its Session is idle too for the moment between a run's end and
   * the next, when the result of a Call it released came in just before that end; only the host
   * can tell. A result a failed run left stays pending, so that is not waited for without end.
   */
  const isDone = Effect.fnUntraced(function* (child: LumeChild) {
    const info = yield* lumeCall("sessions.info", async () =>
      (await context.link.client()).sessions.info(child.sessionId),
    ).pipe(Effect.result);
    if (info._tag === "Success") {
      // Its next status is a change of its own.
      if (info.success !== undefined && info.success.status !== "idle") return false;
      if ((info.success?.pending ?? 0) === 0) return true;
    }
    return !(yield* retryLater(child));
  });

  /**
   * The transcript a child is projected from: its live window, completed from its history when the
   * window starts after what T3 shows. Undefined when that failed and is to be tried again: the
   * link can drop during the read, which says nothing of the child.
   */
  const readChild = Effect.fnUntraced(function* (child: LumeChild, basis: TranscriptView) {
    // Number turns from the beginning on resume too. The live window alone can start
    // mid-transcript, after an earlier turn that launched another child.
    const first = basis.turns.at(0);
    if (first === undefined || child.turns.has(first.item)) return basis;
    if (child.watch.snapshot().earlier === undefined) return basis;
    if (child.retryDue) return undefined;
    const history = yield* lumeCall("session.history", async () => {
      const client = await context.link.client();
      const observer = await client.sessions.observe(child.sessionId);
      try {
        return await completeTranscript(observer, child.watch);
      } finally {
        await observer.close();
      }
    }).pipe(Effect.result);
    if (history._tag === "Success") {
      child.retries = 0;
      return history.success;
    }
    if (yield* retryLater(child)) return undefined;
    yield* Effect.logWarning(
      "T3 Code shows a lume agent without its earlier turns",
      history.failure,
    );
    return basis;
  });

  /**
   * Brings a finished child that works again back to running, before what it does now: the run
   * that continued it takes the child's thread over from its card.
   */
  const reopen = Effect.fnUntraced(function* (child: LumeChild, prompt: string) {
    const place = child.continuedBy?.place;
    if (place !== undefined && place.threadId === child.card.threadId)
      child.card = {
        ...child.card,
        runId: place.runId,
        parentNodeId: place.rootNodeId,
        providerThreadId: place.providerThreadId,
        providerTurnId: place.providerTurnId,
      };
    child.status = "running";
    child.prompt = prompt === "" ? child.prompt : prompt;
    child.result = null;
    child.startedAt = yield* DateTime.now;
    child.completedAt = null;
    yield* publish(child);
    yield* context.settled();
  });

  /** Whether T3 has not shown `run` of a finished child; of one it knew, those since it went on. */
  const isNewRun = (child: LumeChild, run: LumeRun) =>
    child.turns.size > 0
      ? !child.turns.has(run.item)
      : child.continuedAt === undefined || (run.startedAt ?? "") >= child.continuedAt;

  /**
   * Brings a child up to its transcript: its turns, then its status and result. A settled child,
   * one its caller's message brought no new work, or one whose feed failed, is released.
   */
  const project = Effect.fnUntraced(function* (child: LumeChild) {
    if (child.released) return;
    const feed = child.watch.feed.view;
    if (feed.state === "failed") {
      // A finished child that cannot be read again stays as it ended.
      if (isOrchestrationV2WorkActive(child.status)) {
        child.status = "failed";
        child.result = feed.error.message;
        child.completedAt = yield* DateTime.now;
        yield* publish(child);
      }
      return yield* release(child);
    }
    // Archive presentation notes follow the runs they describe. Never publish a partial replay.
    if (feed.state !== "live") return;
    const basis = child.watch.view;
    const finished = !isOrchestrationV2WorkActive(child.status);
    if (basis === child.view && !finished) return;
    const view = yield* readChild(child, basis);
    if (view === undefined) return;
    child.view = basis;
    let next = childState(view);
    if (finished) {
      const works =
        next.status === "running" || [...childRuns(view)].some((run) => isNewRun(child, run));
      if (!works) return yield* release(child);
      yield* reopen(child, next.prompt);
    }
    yield* projectTurns(child, view);
    if (next.status === "running") child.retries = 0;
    else if (!(yield* isDone(child))) next = { ...next, status: "running", result: null };
    let changed = child.stale;
    child.stale = false;
    const selected = basis.selected;
    if (selected && (!child.selected || !sameFacts(selected, child.selected))) {
      child.selected = selected;
      changed = true;
    }
    if (next.prompt !== "" && next.prompt !== child.prompt) {
      child.prompt = next.prompt;
      changed = true;
    }
    if (next.result !== null && next.result.trim() !== "" && next.result !== child.result) {
      child.result = next.result;
      changed = true;
    }
    const status = next.status === "running" && child.waits.size > 0 ? "waiting" : next.status;
    const ended = !isOrchestrationV2WorkActive(status);
    if (status !== child.status) {
      child.status = status;
      child.completedAt = ended ? yield* DateTime.now : null;
      changed = true;
    }
    if (changed) yield* publish(child);
    if (ended) yield* release(child);
  });

  /** Projects every child whose transcript changed. */
  const projectAll = Effect.fnUntraced(function* () {
    for (const child of children.values()) yield* project(child);
  });

  /**
   * Stops child Session `sessionId` with what it started, and nothing else of the thread. Resolves
   * with its end when it had ended; the end of one stopped now comes from its own transcript.
   */
  const stop = Effect.fnUntraced(function* (sessionId: string, requestedAt?: DateTime.Utc) {
    const child = children.get(sessionId);
    if (child === undefined) return yield* lumeProtocolError("T3 Code does not follow this agent");
    // Its caller gave it another task after this Stop was asked for.
    if (requestedAt !== undefined && DateTime.isGreaterThan(child.startedAt, requestedAt)) return;
    const { status, completedAt, result } = child;
    if (completedAt !== null && !isOrchestrationV2WorkActive(status))
      return {
        status: status === "completed" || status === "failed" ? status : "cancelled",
        completedAt,
        result,
      } satisfies ProviderAdapterSubagentOutcome;
    yield* lumeCall("session.stop", async () => {
      const session = await (await context.link.client()).sessions.get(sessionId);
      try {
        await session.stop("Stopped from T3 Code.");
      } finally {
        await session.close();
      }
    });
  });

  // Neither closing T3 nor losing the parent feed tells us that the host stopped a child.
  const detach = Effect.fnUntraced(function* () {
    for (const child of children.values()) {
      if (child.released) continue;
      child.released = true;
      yield* Effect.promise(() => child.watch.close().catch(() => undefined));
    }
    children.clear();
    known.clear();
  });

  return {
    /** Shows the child Sessions a tool Call of a T3 turn's run started or continued. */
    show: (turn: LumeTurn, part: ToolPart) => show({ turn, appThread: turn.input.appThread }, part),
    threadOf,
    expect,
    resume,
    lose,
    stop,
    project: projectAll,
    detach,
    /** Whether a child T3 shows still runs, or may: one just continued is read again first. */
    get running() {
      return [...children.values()].some((child) => !child.released);
    },
  };
}
