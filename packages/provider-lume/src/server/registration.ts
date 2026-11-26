import type { ConnectedClient, SessionWatch } from "@repo/session-client";
import type { AgentSession } from "@repo/session-model";
import { transcript, type TranscriptView, transcriptView } from "@repo/transcript";
import type {
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { lumeCheckout, type LumeLink } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeItemContext } from "./turn.ts";

export interface LumeRegistrationContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly providerSessionId: ProviderSessionId;
  readonly initialNativeThreadId: string | null | undefined;
  /** The T3 project folder a new Session's checkout names. */
  readonly cwd: string;
  readonly eventPermit: Semaphore.Semaphore;
  readonly link: LumeLink;
  readonly mcp: (threadId: ThreadId) => Effect.Effect<McpProviderSessionConfig | undefined>;
  readonly records: LumeRecords;
  readonly turnActive: () => boolean;
  /** Called after the Session's transcript or its feed changed. */
  readonly onChange: () => void;
  readonly closed: () => boolean;
}

/** The lume Session one T3 thread runs on, and the transcript watch that shows it. */
export interface LumeAttachment {
  readonly sessionId: string;
  readonly watch: SessionWatch<TranscriptView>;
}

/**
 * T3's thread MCP server as the Session's client servers. lume holds them in memory for the
 * Session, so every open supplies them; the header carries a bearer token, so keep it out of logs.
 */
const lumeClientServers = (config: McpProviderSessionConfig) => ({
  servers: {
    "t3-code": {
      transport: "http",
      url: config.endpoint,
      headers: { Authorization: config.authorizationHeader },
    },
  },
});

/**
 * Binds the T3 thread to one lume Session: a new one in the project's checkout, or the one its
 * native thread ref names. The watch it opens is the reconnecting link's, so it resumes after a
 * lost connection on its own; Session handles do not follow the link, so `session()` opens one
 * again on the current Client.
 */
export function makeLumeRegistration(context: LumeRegistrationContext) {
  const { driver, records } = context;
  let attachment: LumeAttachment | undefined;
  let handle: { readonly client: ConnectedClient; readonly session: AgentSession } | undefined;

  const threadRef = (sessionId: string) => ({
    driver,
    nativeId: sessionId,
    strength: "strong" as const,
  });

  /** The attached Session's handle on the link's current Client. */
  const session = async (): Promise<AgentSession> => {
    if (!attachment) throw lumeProtocolError("This lume thread is not attached");
    const client = await context.link.client();
    if (handle?.client === client) return handle.session;
    const opened = await client.sessions.open({ id: attachment.sessionId });
    handle = { client, session: opened };
    return opened;
  };

  const register = Effect.fn("LumeRegistration.register")(function* (
    args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
  ) {
    if (context.closed()) return yield* lumeProtocolError("This lume session is closed");
    if (context.turnActive())
      return yield* lumeProtocolError("Cannot change lume sessions during an active turn");
    const existing = args.forceNewNativeThread ? undefined : args.existingProviderThread;
    if (
      existing &&
      (existing.driver !== driver || existing.providerInstanceId !== context.instanceId)
    )
      return yield* lumeProtocolError("This lume thread belongs to another provider instance");
    const requestedId =
      existing?.nativeThreadRef?.nativeId ?? context.initialNativeThreadId ?? undefined;
    const thread = records.thread;
    if (
      attachment &&
      thread?.appThreadId === args.threadId &&
      (requestedId === undefined || requestedId === attachment.sessionId)
    )
      return thread;
    if (attachment)
      return yield* lumeProtocolError("Open a new lume session to attach another thread");

    const mcp = yield* context.mcp(args.threadId);
    const opened = yield* lumeCall("sessions.open", async () => {
      const client = await context.link.client();
      const session = await client.sessions.open(
        requestedId === undefined ? { checkout: lumeCheckout(context.cwd) } : { id: requestedId },
      );
      return { client, session };
    });
    handle = opened;
    const sessionId = opened.session.id;
    if (mcp !== undefined)
      yield* lumeCall("mcp.clientServers", async () => {
        const outcome = await opened.client.extension.call(
          "mcp",
          "clientServers",
          lumeClientServers(mcp),
          { session: sessionId },
        );
        if ("failed" in outcome) throw new Error(outcome.failed.message);
      }).pipe(
        // The thread still runs without T3's tools; lume's own servers stay available.
        Effect.catch((error) =>
          Effect.logWarning("lume did not take T3 Code's MCP server", error.detail),
        ),
      );

    const createdAt = yield* DateTime.now;
    return yield* Effect.gen(function* () {
      const registered: OrchestrationV2ProviderThread = existing
        ? {
            ...existing,
            providerSessionId: context.providerSessionId,
            nativeThreadRef: threadRef(sessionId),
            status: "idle",
            updatedAt: createdAt,
          }
        : {
            id: context.idAllocator.derive.providerThread({
              driver,
              providerInstanceId: context.instanceId,
              nativeThreadId: sessionId,
            }),
            driver,
            providerInstanceId: context.instanceId,
            providerSessionId: context.providerSessionId,
            appThreadId: args.threadId,
            ownerNodeId: null,
            nativeThreadRef: threadRef(sessionId),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          };
      records.setThread(registered);
      // Watching starts once the thread is known, so the first projection can place what it shows.
      const watch = context.link.link.session(sessionId).watch(transcript, transcriptView());
      watch.subscribe(context.onChange);
      watch.feed.subscribe(context.onChange);
      attachment = { sessionId, watch };
      yield* records.updateSession("ready");
      yield* records.publishSession();
      yield* context.emit({ type: "provider_thread.updated", driver, providerThread: registered });
      return registered;
    }).pipe(context.eventPermit.withPermits(1));
  });

  /** Whether `candidate` is the thread this session runs. */
  const valid = (candidate: OrchestrationV2ProviderThread) =>
    records.thread !== undefined &&
    attachment !== undefined &&
    candidate.driver === driver &&
    candidate.providerInstanceId === context.instanceId &&
    candidate.nativeThreadRef?.nativeId === attachment.sessionId;

  /** Stops watching and gives the handle back; lume's Session and its runs go on. */
  const close = Effect.fn("LumeRegistration.close")(function* () {
    const current = attachment;
    const held = handle;
    attachment = undefined;
    handle = undefined;
    yield* Effect.promise(async () => {
      await current?.watch.close().catch(() => undefined);
      await held?.session.close().catch(() => undefined);
    });
  });

  return {
    get attachment() {
      return attachment;
    },
    session,
    register,
    valid,
    close,
  };
}

export type LumeRegistration = ReturnType<typeof makeLumeRegistration>;
