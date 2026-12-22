import {
  type ConnectedClient,
  ConnectError,
  connect,
  createClient,
  type ReconnectingClient,
} from "@repo/session-client";
import type { Connection } from "@repo/wire";

import { errorText, lumeProtocolError } from "./errors.ts";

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
  const failure = (message: string) => {
    const detail = diagnostic();
    return lumeProtocolError(
      detail === ""
        ? `lume is unreachable: ${message}`
        : `lume is unreachable: ${message}\n${detail}`,
    );
  };
  return {
    link,
    // A link that is waiting out a retry would hold a T3 command until lume comes back; T3
    // shows the failure instead and the user retries.
    client: () =>
      new Promise<ConnectedClient>((resolve, reject) => {
        const check = () => {
          const state = link.link.view;
          if (state.state !== "waiting" && state.state !== "failed") return false;
          reject(failure(state.failure.message));
          return true;
        };
        if (check()) return;
        const unsubscribe = link.link.subscribe(() => {
          if (check()) unsubscribe();
        });
        link.client().then(resolve, reject).finally(unsubscribe);
      }),
    close: () => link.close(),
  };
}
