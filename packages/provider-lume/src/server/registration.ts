import type { ConnectedClient, SessionWatch } from "@repo/session-client";
import type { AgentOpen, AgentSession } from "@repo/session-model";
import { transcript, type TranscriptView, transcriptView } from "@repo/transcript";
import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import type * as Semaphore from "effect/Semaphore";

import { RemoteError } from "@repo/wire";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { LumeLink } from "./connection.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import type { LumeRecords } from "./records.ts";
import type { LumeItemContext } from "./turn.ts";

export interface LumeRegistrationContext extends Pick<
  LumeItemContext,
  "driver" | "instanceId" | "idAllocator" | "emit"
> {
  readonly providerSessionId: ProviderSessionId;
  readonly initialNativeThreadId: string | null | undefined;
  /** The T3 project folder a new Session's checkout names, on the host's own machine. */
  readonly cwd: string;
  readonly eventPermit: Semaphore.Semaphore;
  readonly link: LumeLink;
  readonly mcp: (threadId: ThreadId) => Effect.Effect<McpProviderSessionConfig | undefined>;
  readonly records: LumeRecords;
  readonly turnActive: () => boolean;
  /** Called after the Session's transcript or its feed changed. */
  readonly onChange: () => void;
  /** Lets go of what the thread shows of its Session, before another one takes its place. */
  readonly onReplace: Effect.Effect<void>;
  readonly closed: () => boolean;
}

/** The lume Session one T3 thread runs on, and the transcript watch that shows it. */
export interface LumeAttachment {
  readonly fresh: boolean;
  readonly sessionId: string;
  readonly watch: SessionWatch<TranscriptView>;
}

/**
 * T3's thread MCP server as the Session's client servers. lume holds them in memory for the
 * Session's worker, so every new Client supplies them again; the header carries a bearer token, so
 * keep it out of logs.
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

const DETACH_TIMEOUT = "3 seconds";
/** How long a reattach waits on lume to open the handle and take T3's MCP server. */
const REATTACH_TIMEOUT = "10 seconds";
/**
 * How long a thread's own Session is asked for while the host does not answer: one that is still
 * starting is soon there, and T3's last retry comes only a minute later.
 */
const STARTING = { schedule: Schedule.spaced("250 millis"), times: 20 } as const;

/** The servers lume left out of a `clientServers` answer, each with why. */
const lumeServersLeftOut = (value: unknown): ReadonlyArray<string> => {
  const servers = Predicate.isObject(value) ? (value as { servers?: unknown }).servers : undefined;
  if (!Array.isArray(servers)) return [];
  return servers.flatMap((server: unknown) =>
    Predicate.isObject(server) && typeof (server as { reason?: unknown }).reason === "string"
      ? [`${String((server as { id?: unknown }).id)}: ${(server as { reason: string }).reason}`]
      : [],
  );
};

interface LumeHandle {
  readonly client: ConnectedClient;
  readonly session: AgentSession;
}

/**
 * Whether lume answered the request with a refusal, and so did nothing for it. A connection that
 * ended, or a host that is not ready, says nothing about what became of the request.
 */
export const isLumeRefusal = ({ payload }: ProviderAdapter.ProviderAdapterProtocolError) =>
  payload instanceof RemoteError &&
  ["invalid", "not-found", "deleted", "refused", "unauthorized"].includes(payload.code);

/** Whether lume says it has no such Session, or that it was deleted. */
export const isLumeSessionGone = ({ payload }: ProviderAdapter.ProviderAdapterProtocolError) =>
  payload instanceof RemoteError && ["not-found", "deleted"].includes(payload.code);

/** Gives a handle back; a connection that ended took its handles with it. */
const giveBack = (session: AgentSession | undefined) =>
  session?.close().catch(() => undefined) ?? Promise.resolve();

/**
 * Binds the T3 thread to one lume Session: a new one in the project's checkout, or the one its
 * native thread ref names. Its watch follows the reconnecting link; handles do not, so every write
 * goes through `opened()` on the current Client, and `reattach()` re-offers T3's MCP server.
 */
export function makeLumeRegistration(context: LumeRegistrationContext) {
  const { driver, records } = context;
  let attachment: LumeAttachment | undefined;
  let handle: LumeHandle | undefined;
  /** The open in flight on a Client, which every caller there shares. */
  let opening:
    | { readonly client: ConnectedClient; readonly handle: Promise<LumeHandle> }
    | undefined;
  /** The app thread whose MCP server the Session takes, once registered. */
  let mcpThread: ThreadId | undefined;
  /** The Client that last took T3's MCP server for the Session, and the credential it was with. */
  let offeredOn: ConnectedClient | undefined;
  let offeredWith: string | undefined;

  const threadRef = (sessionId: string) => ({
    driver,
    nativeId: sessionId,
    strength: "strong" as const,
  });

  /**
   * The attached Session's handle on the link's current Client, and that Client: a call naming
   * the Session on the Client needs the handle open there.
   */
  const opened = async (): Promise<LumeHandle> => {
    const client = await context.link.client();
    if (!attachment) throw lumeProtocolError("This lume thread is not attached");
    if (handle?.client === client) return handle;
    if (opening?.client !== client) opening = { client, handle: openOn(client, attachment) };
    return opening.handle;
  };

  const openOn = async (client: ConnectedClient, owner: LumeAttachment): Promise<LumeHandle> => {
    try {
      const session = await client.sessions.open({ id: owner.sessionId });
      // The thread closed, took another Session or moved to a newer Client meanwhile.
      if (attachment !== owner || opening?.client !== client) {
        await giveBack(session);
        throw lumeProtocolError("This lume thread is no longer attached here");
      }
      handle = { client, session };
      return handle;
    } finally {
      if (opening?.client === client) opening = undefined;
    }
  };

  const session = async (): Promise<AgentSession> => (await opened()).session;

  /** Gives the Session T3's MCP server on `client`; the thread still runs without it. */
  const offerMcp = Effect.fnUntraced(function* (
    client: ConnectedClient,
    sessionId: string,
    threadId: ThreadId,
  ) {
    const mcp = yield* context.mcp(threadId);
    if (mcp === undefined) return;
    yield* lumeCall("mcp.clientServers", async () => {
      const outcome = await client.extension.call("mcp", "clientServers", lumeClientServers(mcp), {
        session: sessionId,
      });
      if ("failed" in outcome) throw new Error(outcome.failed.message);
      const left = lumeServersLeftOut(outcome.value);
      if (left.length > 0) throw new Error(`MCP servers left out: ${left.join("; ")}`);
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          offeredOn = client;
          offeredWith = mcp.authorizationHeader;
        }),
      ),
      // lume's own servers stay available without T3's tools.
      Effect.catch((error) =>
        Effect.logWarning("lume did not take T3 Code's MCP server", error.detail),
      ),
    );
  });

  /**
   * After the link moved to a new Client, opens the Session's handle there and gives it T3's MCP
   * server again: a replacement worker holds none of the earlier Client's offer.
   */
  const reattach = Effect.fn("LumeRegistration.reattach")(function* () {
    const current = attachment;
    if (current === undefined || mcpThread === undefined) return;
    const thread = mcpThread;
    yield* Effect.gen(function* () {
      const { client } = yield* lumeCall("sessions.open", opened);
      if (client === offeredOn) return;
      yield* offerMcp(client, current.sessionId, thread);
    }).pipe(Effect.timeoutOption(REATTACH_TIMEOUT));
  });

  const register = Effect.fn("LumeRegistration.register")(function* (
    args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
  ) {
    if (context.closed()) return yield* lumeProtocolError("This lume session is closed");
    // A cached attachment cannot resume a permanently refused watch. Following children on
    // that link would report them failed, even though their host still owns them.
    const link = context.link.link.link.view;
    if (link.state === "failed") return yield* lumeProtocolError(link.failure.message);
    const feed = attachment?.watch.feed.view;
    if (feed?.state === "failed") return yield* lumeProtocolError(feed.error.message, feed.error);
    if (context.turnActive())
      return yield* lumeProtocolError("Cannot change lume sessions during an active turn");
    const existing = args.existingProviderThread;
    if (
      existing &&
      (existing.driver !== driver || existing.providerInstanceId !== context.instanceId)
    )
      return yield* lumeProtocolError("This lume thread belongs to another provider instance");
    const replaces = args.forceNewNativeThread === true;
    const requestedId = replaces
      ? undefined
      : (existing?.nativeThreadRef?.nativeId ?? context.initialNativeThreadId ?? undefined);
    const thread = records.thread;
    const sameThread = thread?.appThreadId === args.threadId;
    if (
      attachment &&
      !replaces &&
      sameThread &&
      (requestedId === undefined || requestedId === attachment.sessionId)
    ) {
      // The thread was on another provider meanwhile, which had T3's tools.
      const mcp = yield* context.mcp(args.threadId);
      if (mcp !== undefined && mcp.authorizationHeader !== offeredWith) {
        const { client } = yield* lumeCall("sessions.open", opened);
        yield* offerMcp(client, attachment.sessionId, args.threadId);
      }
      return thread;
    }
    if (attachment && !(replaces && sameThread))
      return yield* lumeProtocolError("Open a new lume session to attach another thread");

    const first = yield* requestedId === undefined
      ? create(args.parentNativeThreadId)
      : openFirst({ id: requestedId }).pipe(
          // Opening it again repeats nothing. An answer of lume's, or a refused link, stands.
          Effect.retry({
            ...STARTING,
            while: (error) =>
              !isLumeRefusal(error) &&
              !context.closed() &&
              context.link.link.link.view.state !== "failed",
          }),
        );
    return yield* attach(args, first, requestedId === undefined).pipe(
      Effect.onError(() =>
        Effect.promise(async () => {
          if (handle !== first) await giveBack(first.session);
        }),
      ),
    );
  });

  /** Opens a Session's first handle; one that arrives after nobody waits for it is given back. */
  const openFirst = (options: AgentOpen) =>
    Effect.suspend(() => {
      let abandoned = false;
      return lumeCall("sessions.open", async (): Promise<LumeHandle> => {
        const client = await context.link.client();
        const session = await client.sessions.open(options);
        if (abandoned || context.closed()) {
          await giveBack(session);
          throw lumeProtocolError("This lume session is closed");
        }
        return { client, session };
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => (abandoned = true))));
    });

  /**
   * Creates a Session in the project's checkout, under `parent` when T3 names one. lume may refuse
   * the parent (a deleted one, its depth limit, a role that runs only at the top); the link is
   * only for show, so the Session is then created without it. Only a refusal is tried again:
   * after any other failure the first Session may exist.
   */
  const create = (parent: string | undefined) => {
    const root = { checkout: { folder: context.cwd } };
    if (parent === undefined) return openFirst(root);
    return openFirst({ ...root, parent }).pipe(
      Effect.catchIf(isLumeRefusal, (refusal) =>
        Effect.logWarning("lume refused a Session's parent; opening it without one", {
          parent,
          reason: refusal.detail,
        }).pipe(Effect.andThen(openFirst(root))),
      ),
    );
  };

  /** Makes `first` the thread's Session, in the place of the one it has, if any. */
  const attach = Effect.fnUntraced(function* (
    args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
    first: LumeHandle,
    fresh: boolean,
  ) {
    const existing = args.existingProviderThread;
    const sessionId = first.session.id;
    yield* offerMcp(first.client, sessionId, args.threadId);

    const createdAt = yield* DateTime.now;
    return yield* Effect.gen(function* () {
      if (context.closed()) return yield* lumeProtocolError("This lume session is closed");
      if (attachment) {
        yield* context.onReplace;
        yield* close();
      }
      handle = first;
      mcpThread = args.threadId;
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
      attachment = { sessionId, watch, fresh };
      yield* records.updateSession("ready");
      yield* records.publishSession();
      yield* context.emit({ type: "provider_thread.updated", driver, providerThread: registered });
      return registered;
    }).pipe(Effect.uninterruptible, context.eventPermit.withPermits(1));
  });

  /** Whether `candidate` is the thread this session runs. */
  const valid = (candidate: OrchestrationV2ProviderThread) =>
    records.thread !== undefined &&
    attachment !== undefined &&
    candidate.driver === driver &&
    candidate.providerInstanceId === context.instanceId &&
    candidate.nativeThreadRef?.nativeId === attachment.sessionId;

  /**
   * Stops watching and gives the handle back; lume's Session and its runs go on. A host that does
   * not answer the detach in time keeps the handle until its connection ends.
   */
  const close = Effect.fn("LumeRegistration.close")(function* () {
    const current = attachment;
    const held = handle;
    attachment = undefined;
    handle = undefined;
    yield* Effect.promise(async () => {
      await current?.watch.close().catch(() => undefined);
      await giveBack(held?.session);
    }).pipe(Effect.timeoutOption(DETACH_TIMEOUT));
  });

  return {
    get attachment() {
      return attachment;
    },
    opened,
    session,
    reattach,
    register,
    valid,
    close,
  };
}

export type LumeRegistration = ReturnType<typeof makeLumeRegistration>;
