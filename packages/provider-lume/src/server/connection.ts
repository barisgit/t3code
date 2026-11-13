import { Client, type SessionAttachment } from "@repo/client";
import {
  peerSupports,
  type ObservedSessionEvent,
  type SessionEntry,
  type SessionModelsResult,
} from "@repo/protocol";
import type { ThreadId } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import type { LumeSettings } from "../settings.ts";
import { makeLumeRouteOpener } from "./bridge.ts";
import { lumeCall, lumeProtocolError } from "./errors.ts";
import { captureInitialSelection } from "./initialSelection.ts";
import {
  lumeBridgeCommand,
  lumeLaunchDocument,
  lumeMcpInputs,
  type LumeSessionRef,
} from "./launch.ts";
import type { LumeSelection } from "./selection.ts";

const CLIENT_INFO = { name: "t3-code", version: "0.0.0" };
// Detaching is a courtesy: the bridges end on stdin EOF whether or not lume answered it.
const CLOSE_TIMEOUT = "5 seconds";

/** The lume Session one T3 thread runs on, with its live attachment. */
export interface LumeConnection {
  readonly scope: Scope.Closeable;
  readonly client: Client;
  readonly attachment: SessionAttachment;
  readonly session: LumeSessionRef;
  readonly choices: boolean;
  readonly initial: LumeSelection | undefined;
  /** What lume reported when T3 attached, before any event T3 observed. */
  readonly liveState: SessionAttachment["state"]["liveState"];
  /** Delivers the events held since the attach, then every later one as it arrives. */
  readonly release: () => void;
  applied: LumeSelection;
  catalog: SessionModelsResult | undefined;
}

export interface LumeConnectorContext {
  readonly settings: LumeSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: Context.Context<ChildProcessSpawner.ChildProcessSpawner>;
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  /** The latest catalog a live Session reported, which the provider snapshot publishes. */
  readonly catalog: SubscriptionRef.SubscriptionRef<SessionModelsResult | undefined> | undefined;
  readonly onEvent: (sessionId: string, event: ObservedSessionEvent) => void;
  readonly onChildAttached: (sessionId: string, entries: ReadonlyArray<SessionEntry>) => void;
  /** Called once a connection T3 did not close is gone. */
  readonly onLost: (detail: string) => void;
}

const ensureReady = Effect.fn("LumeConnection.ensureReady")(function* (
  client: Client,
  id: string,
): Effect.fn.Return<LumeSessionRef, ReturnType<typeof lumeProtocolError>> {
  const launched = client.launched;
  if (launched?.type === "refused") return yield* lumeProtocolError(launched.message);
  const ensured = yield* lumeCall("app.ensureSession", () => client.ensureSession({ id }));
  switch (ensured.status) {
    case "ready":
      return { sessionId: ensured.sessionId, familyRootSessionId: ensured.familyRootSessionId };
    case "missing_model":
      return yield* lumeProtocolError("lume has no model to run. Choose one in lume first.");
    case "sign_in_required":
      return yield* lumeProtocolError(
        `lume needs a sign-in to ${ensured.target} to run ${ensured.model}. Sign in with lume first.`,
      );
    case "trust_required":
      return yield* lumeProtocolError(
        "lume does not trust this workspace. Trust it in lume, or turn on Trust workspaces in this lume instance's settings.",
      );
    case "session_not_found":
      return yield* lumeProtocolError("lume no longer has this session.");
    case "workspace_mismatch":
      return yield* lumeProtocolError("This lume session belongs to another workspace.");
    case "no_session":
      return yield* lumeProtocolError("lume did not open a session for this workspace.");
  }
});

/**
 * Opens lume clients for one T3 provider session. Each connection lives in its own child of the
 * caller's scope: closing it detaches and reaps that client's bridges, and never stops lume's
 * Sessions or host.
 */
export const makeLumeConnector = Effect.fn("makeLumeConnector")(function* (
  context: LumeConnectorContext,
) {
  const parent = yield* Effect.scope;

  const connectIn = Effect.fn("LumeConnection.connectIn")(function* (
    scope: Scope.Closeable,
    threadId: ThreadId,
    resume: LumeSessionRef | undefined,
  ) {
    const open = yield* makeLumeRouteOpener(scope, (route) =>
      lumeBridgeCommand({
        settings: context.settings,
        cwd: context.cwd,
        environment: context.environment,
        route,
      }),
    ).pipe(Effect.provideContext(context.spawner));
    const launch = lumeLaunchDocument({
      cwd: context.cwd,
      environment: context.environment,
      trustWorkspace: context.settings.trustWorkspace,
      resume,
    });
    const client = yield* lumeCall("connect", async () =>
      Client.connect(await open({ type: "home" }), {
        client: CLIENT_INFO,
        launch,
        open,
        deferCatalogHistory: true,
      }),
    );
    // A bridge that never answers the detach must not keep the route scopes, closed next, open.
    let closing = false;
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closing = true;
      }).pipe(
        Effect.andThen(lumeCall("close", () => client.close())),
        Effect.timeoutOption(CLOSE_TIMEOUT),
        Effect.ignore,
      ),
    );
    const lost = (reason: string | undefined) => {
      if (!closing)
        context.onLost(reason ? `lume connection lost: ${reason}` : "lume connection lost");
    };
    client.onConnectionLost(lost);

    const ref = yield* ensureReady(client, resume?.sessionId ?? (yield* randomUuidV4));
    const mcp = yield* context.mcpSessions.read(threadId);
    // Events are held until the caller has seeded from the snapshot they follow.
    let held: Array<ObservedSessionEvent> | undefined = [];
    const { attachment, liveState } = yield* lumeCall("session.attach", async () => {
      const attached = await client.attach(ref.sessionId, {
        familyRootSessionId: ref.familyRootSessionId,
        renderers: [],
        streamAppends: true,
        ...(mcp === undefined ? {} : { extensionInputs: lumeMcpInputs(mcp) }),
      });
      // The Session's own route can end while the home route lives on.
      attached.onChange((state) => {
        if (state.status === "detached") lost("its Session's bridge closed");
      });
      attached.observeEvents((envelope) => {
        if (held) held.push(envelope.event);
        else context.onEvent(ref.sessionId, envelope.event);
      });
      return { attachment: attached, liveState: attached.state.liveState };
    });
    const choices = peerSupports(client.hello, "sessionChoices");
    const catalog = choices
      ? yield* lumeCall("session.models", () => attachment.models())
      : undefined;
    if (catalog !== undefined && context.catalog)
      yield* SubscriptionRef.set(context.catalog, catalog);
    const initial = catalog === undefined ? undefined : captureInitialSelection(catalog);
    return {
      scope,
      client,
      attachment,
      session: ref,
      choices,
      initial,
      liveState,
      release: () => {
        for (const event of held ?? []) context.onEvent(ref.sessionId, event);
        held = undefined;
      },
      applied: initial ?? {},
      catalog,
    } satisfies LumeConnection;
  });

  /** Attaches to the Session `resume` names, or a new one, holding its events until `release`. */
  const connect = Effect.fn("LumeConnection.connect")(function* (
    threadId: ThreadId,
    resume: LumeSessionRef | undefined,
  ) {
    const scope = yield* Scope.fork(parent);
    return yield* connectIn(scope, threadId, resume).pipe(
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });

  /** Children run on the family's route; each gets an attachment of its own. */
  const observeChild = (conn: LumeConnection, childId: string) =>
    lumeCall("session.attach", async () => {
      const attachment = await conn.client.attach(childId, {
        familyRootSessionId: conn.session.familyRootSessionId,
        renderers: [],
        streamAppends: true,
      });
      attachment.observeEvents((envelope) => context.onEvent(childId, envelope.event));
      context.onChildAttached(
        childId,
        [...attachment.state.transcript].map((entry) => entry.entry),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not observe a lume executor child", error.detail),
      ),
      Effect.forkIn(parent),
      Effect.asVoid,
    );

  return { connect, observeChild };
});

export type LumeConnector = Effect.Success<ReturnType<typeof makeLumeConnector>>;
