import { MessageId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

export class ProviderContinuationDispatchError extends Schema.TaggedError<ProviderContinuationDispatchError>()(
  "ProviderContinuationDispatchError",
  { cause: Schema.Defect() },
) {}

export interface ProviderContinuationRequest {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly driver: ProviderDriverKind;
  readonly detail: string | null;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  };
  /** Optional backoff before dispatching a retried delegated completion wake. */
  readonly delayMs?: number;
  /** adapter_buffered (default) ingests existing CLI output; message_text delivers app-owned wake text. */
  readonly delivery?: "adapter_buffered" | "message_text";
  readonly messageId?: MessageId;
  readonly dispatchIfCurrent?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    /** The thread `effect` starts a turn on, as it stands now; absent when it starts none. */
    thread?: OrchestrationV2AppThread,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent?: (retry?: boolean) => Effect.Effect<void>;
  /** Called when the run this request dispatched ends without starting, such as a cancelled queued run. */
  readonly onRunEndedWithoutStarting?: () => Effect.Effect<void>;
}

export interface TrackedProviderContinuationRequest {
  readonly request: ProviderContinuationRequest;
  /** Call once the work the request starts is tracked elsewhere. */
  readonly release: () => void;
  /** The request's dispatch committed or failed. */
  readonly settle: (failure?: ProviderContinuationDispatchError) => void;
}

/** The default drops requests; share the live layer with the worker that drains them. */
export class ProviderContinuationRequests extends Context.Reference<{
  readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<void>;
  readonly take: Effect.Effect<TrackedProviderContinuationRequest>;
  /** For the serialized send, waits for wakes offered before or during history catch-up to dispatch. */
  readonly awaitDispatched?: <E, R>(
    providerThreadId: ProviderThreadId,
    history: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | ProviderContinuationDispatchError, R>;
  /** Counts a run that is on its way for the thread. Call the result once it is active or failed. */
  readonly track?: (threadId: ThreadId) => () => void;
  /** Ends when the next run on its way for the thread settles. Undefined when there is none. */
  readonly settled?: (threadId: ThreadId) => Effect.Effect<void> | undefined;
}>("@t3tools/provider-core/server/ProviderContinuationRequests", {
  defaultValue: () => ({ offer: () => Effect.void, take: Effect.never }),
}) {}

export const layer = Layer.effect(
  ProviderContinuationRequests,
  Effect.gen(function* () {
    const quiescence = yield* Quiescence;
    const queue = yield* Queue.unbounded<TrackedProviderContinuationRequest>();
    type Dispatch = Deferred.Deferred<void, ProviderContinuationDispatchError>;
    const dispatching = new Map<ProviderThreadId, Set<Dispatch>>();
    const catchingUp = new Map<ProviderThreadId, Set<Dispatch>>();
    const open = new Map<ThreadId, { count: number; next: Deferred.Deferred<void> }>();
    const track = (threadId: ThreadId) => {
      const entry = open.get(threadId) ?? { count: 0, next: Deferred.makeUnsafe<void>() };
      entry.count += 1;
      open.set(threadId, entry);
      return () => {
        const settled = entry.next;
        entry.count -= 1;
        entry.next = Deferred.makeUnsafe<void>();
        if (entry.count === 0) open.delete(threadId);
        Deferred.doneUnsafe(settled, Exit.void);
      };
    };
    return {
      offer: Effect.fn("ProviderContinuationRequests.offer")(function (
        request: ProviderContinuationRequest,
      ) {
        return Effect.suspend(() => {
          const release = quiescence.enqueue();
          const settled = track(request.threadId);
          const id = request.providerThreadId;
          const pending = dispatching.get(id) ?? new Set<Dispatch>();
          const dispatched = Deferred.makeUnsafe<void, ProviderContinuationDispatchError>();
          pending.add(dispatched);
          dispatching.set(id, pending);
          catchingUp.get(id)?.add(dispatched);
          const settle = (failure?: ProviderContinuationDispatchError) => {
            settled();
            pending.delete(dispatched);
            if (pending.size === 0) dispatching.delete(id);
            Deferred.doneUnsafe(dispatched, failure === undefined ? Exit.void : Exit.fail(failure));
          };
          return Queue.offer(queue, { request, release, settle }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                release();
                settle();
              }),
            ),
            Effect.asVoid,
          );
        });
      }),
      take: Queue.take(queue),
      awaitDispatched: Effect.fn("ProviderContinuationRequests.awaitDispatched")(function* <E, R>(
        providerThreadId: ProviderThreadId,
        history: Effect.Effect<void, E, R>,
      ) {
        // Observe before projecting history: a wake can fail before the feed reports it is live.
        const observed = yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const pending = new Set(dispatching.get(providerThreadId));
            catchingUp.set(providerThreadId, pending);
            return pending;
          }),
          (pending) => Effect.as(history, pending),
          () => Effect.sync(() => catchingUp.delete(providerThreadId)),
        );
        yield* Effect.forEach(observed, Deferred.await, { discard: true });
      }),
      track,
      settled: (threadId: ThreadId) => {
        const entry = open.get(threadId);
        return entry === undefined ? undefined : Deferred.await(entry.next);
      },
    };
  }),
);
