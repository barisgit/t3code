import {
  type ConnectedClient,
  ConnectError,
  connect,
  createClient,
  type ReconnectingClient,
} from "@repo/session-client";
import type { Connection } from "@repo/wire";
import type { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { LumeSettings } from "../settings.ts";
import { errorText, lumeCall, lumeProtocolError } from "./errors.ts";
import { type LumeCatalog, readLumeCatalog } from "./selection.ts";
import { makeLumeStdio } from "./stdio.ts";
import { type LumeAccounts, makeLumeAccountReader } from "./usageLimits.ts";

/**
 * Opens one connected lume Client: the seam the adapter's reconnecting link calls for every
 * attempt. T3 starts the `lu` stdio entry; tests connect to a backend in memory.
 */
export type LumeConnector = (signal: AbortSignal) => Promise<ConnectedClient>;

/** How long a started entry has to answer `hello`: a cold start brings the host up first. */
const HELLO_TIMEOUT_MS = 30_000;

/**
 * The connector over a freshly started stdio entry per attempt. An entry that does not start, or
 * does not answer `hello` in time, is one the link retries like an unreachable host: an upgrade
 * replaces the executable, so one failed start says nothing of the next.
 */
export const lumeStdioConnector =
  (open: () => Promise<Connection>, helloTimeoutMs = HELLO_TIMEOUT_MS): LumeConnector =>
  async (signal) => {
    const connection = await open().catch((error: unknown) => {
      throw new ConnectError(
        "unreachable",
        `its command did not start: ${errorText(error, "no reason given")}`,
      );
    });
    const timeout = AbortSignal.timeout(helloTimeoutMs);
    try {
      // A failed `connect` closes the connection it was given, which reaps the process.
      return await connect(connection, {
        token: "stdio",
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      // Reaping a refused entry can outlast the timeout; its refusal still stands.
      const refused = error instanceof ConnectError && error.reason !== "unreachable";
      if (refused || !timeout.aborted || signal.aborted) throw error;
      throw new ConnectError(
        "unreachable",
        `lume did not answer within ${helloTimeoutMs / 1000} seconds`,
      );
    }
  };

/** One reconnecting link to lume for the adapter, and the Client it currently runs on. */
export interface LumeLink {
  readonly link: ReconnectingClient<ConnectedClient>;
  /** The connected Client, or a protocol error when the link is failing to connect. */
  readonly client: () => Promise<ConnectedClient>;
  readonly close: () => Promise<void>;
}

export function makeLumeLink(connector: LumeConnector, diagnostic: () => string): LumeLink {
  const link = createClient<ConnectedClient>({ connect: (signal) => connector(signal) });
  const failure = () => {
    const state = link.link.view;
    if (state.state !== "waiting" && state.state !== "failed") return undefined;
    const message = `lume is unreachable: ${state.failure.message}`;
    const detail = diagnostic();
    return lumeProtocolError(detail === "" ? message : `${message}\n${detail}`);
  };
  /** What every caller waits on together. */
  let waiting: PromiseWithResolvers<ConnectedClient> | undefined;
  const settle = (how: (callers: PromiseWithResolvers<ConnectedClient>) => void) => {
    const callers = waiting;
    waiting = undefined;
    if (callers) how(callers);
  };
  // The link's own wait outlasts a failed attempt, so one serves the callers of every attempt.
  let asked = false;
  link.link.subscribe(() => {
    const failed = failure();
    if (failed) settle(({ reject }) => reject(failed));
  });
  return {
    link,
    // A link that is waiting out a retry would hold a T3 command until lume comes back; T3
    // shows the failure instead and the user retries.
    client: () => {
      const failed = failure();
      if (failed) return Promise.reject(failed);
      waiting ??= Promise.withResolvers<ConnectedClient>();
      const { promise } = waiting;
      if (!asked) {
        asked = true;
        link
          .client()
          .finally(() => (asked = false))
          .then(
            (client) => settle(({ resolve }) => resolve(client)),
            (error) => settle(({ reject }) => reject(error)),
          );
      }
      return promise;
    },
    close: () => link.close(),
  };
}

/** What lume last listed that every thread shares; a part is absent until lume listed it. */
export interface LumeListed {
  readonly catalog?: LumeCatalog;
  readonly accounts?: LumeAccounts;
}

export interface LumeConnection {
  readonly link: () => LumeLink;
  readonly client: () => Promise<ConnectedClient>;
  readonly listed: SubscriptionRef.SubscriptionRef<LumeListed>;
  /** The catalogue read on `client`, once unless `refresh` asks for another read. */
  readonly readCatalog: (
    client: ConnectedClient,
    refresh?: boolean,
  ) => Effect.Effect<LumeCatalog, ProviderAdapterProtocolError>;
  /** Lists the accounts again, or waits for the listing under way. */
  readonly refreshAccounts: Effect.Effect<void>;
}

/**
 * The one link that serves the picker, text generation and every thread of an instance, and the
 * one reader of what they share: the catalogue and accounts, read on each Client it opens.
 */
export const makeLumeConnection = Effect.fn("makeLumeConnection")(function* (options: {
  readonly settings: LumeSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Opens a connected Client for each link attempt; by default over a started `lu` stdio entry. */
  readonly connector?: LumeConnector;
}) {
  const providerHost = yield* ProviderHost.ProviderHost;
  const stdio = options.connector
    ? undefined
    : yield* makeLumeStdio({
        command: options.settings.commandPath || "lu",
        args: options.settings.commandArgs,
        cwd: providerHost.paths.cwd,
        env: options.environment,
      });
  const connectClient = options.connector ?? lumeStdioConnector(stdio!.open);
  const opened = yield* Queue.sliding<ConnectedClient>(1);
  let link: LumeLink | undefined;
  // A refused link never connects again and holds no connection; the next use asks lume anew,
  // which says whether the refusal still stands.
  const lumeLink = () => {
    if (link?.link.link.view.state === "failed") link = undefined;
    return (link ??= makeLumeLink(
      async (signal) => {
        const client = await connectClient(signal);
        Queue.offerUnsafe(opened, client);
        return client;
      },
      () => stdio?.diagnostic() ?? "",
    ));
  };
  yield* Effect.addFinalizer(() =>
    link === undefined ? Effect.void : Effect.promise(() => link!.close()),
  );
  const client = () => lumeLink().client();

  const listed = yield* SubscriptionRef.make<LumeListed>({});
  const scope = yield* Effect.scope;
  type CatalogRead = Fiber.Fiber<LumeCatalog, ProviderAdapterProtocolError>;
  let catalogRead: { client: ConnectedClient; read: CatalogRead } | undefined;
  const readCatalog = Effect.fnUntraced(function* (on: ConnectedClient, refresh = false) {
    if (refresh || catalogRead?.client !== on) {
      const read: CatalogRead = yield* lumeCall("catalog.read", () =>
        readLumeCatalog(on, SubscriptionRef.getUnsafe(listed).catalog),
      ).pipe(
        // Publish only the latest read when a thread opens during startup.
        Effect.tap((catalog) =>
          catalogRead?.read === read
            ? SubscriptionRef.update(listed, (before) => ({ ...before, catalog }))
            : Effect.void,
        ),
        // Callers share the read, so it outlives the one that asked for it.
        Effect.forkIn(scope),
      );
      catalogRead = { client: on, read };
    }
    return yield* Fiber.join(catalogRead.read);
  });
  const accounts = yield* makeLumeAccountReader(client, (read) =>
    SubscriptionRef.update(listed, (before) => ({ ...before, accounts: read })),
  );

  // Drafts and text generation need the catalogue without a Session, and a new Client may reach
  // an updated lume. A failed read must not block startup or the next Client's read.
  yield* Stream.fromQueue(opened).pipe(
    Stream.runForEach((next) =>
      accounts.clientOpened.pipe(
        Effect.andThen(readCatalog(next)),
        Effect.catch((error) => Effect.logDebug("Lume catalogue read failed", error)),
      ),
    ),
    Effect.forkScoped,
  );
  if (options.settings.enabled) lumeLink();

  return {
    link: lumeLink,
    client,
    listed,
    readCatalog,
    refreshAccounts: accounts.refresh,
  } satisfies LumeConnection;
});
