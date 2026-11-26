import * as NodeOS from "node:os";

import {
  type ConnectedClient,
  ConnectError,
  connect,
  createClient,
  type ReconnectingClient,
} from "@repo/session-client";
import type { SessionCheckout } from "@repo/session-model";
import type { Connection } from "@repo/wire";

import { lumeProtocolError } from "./errors.ts";

/**
 * Opens one connected lume Client: the seam the adapter's reconnecting link calls for every
 * attempt. T3 starts the `lu` stdio entry; tests connect to a backend in memory.
 */
export type LumeConnector = (signal: AbortSignal) => Promise<ConnectedClient>;

/** How long a started entry has to answer `hello`: a cold start brings the host up first. */
const HELLO_TIMEOUT_MS = 30_000;

/**
 * The connector over a freshly started stdio entry per attempt. An entry that does not answer
 * `hello` in time is closed with its process; the link retries it like an unreachable host.
 */
export const lumeStdioConnector =
  (open: () => Promise<Connection>, helloTimeoutMs = HELLO_TIMEOUT_MS): LumeConnector =>
  async (signal) => {
    const timeout = AbortSignal.timeout(helloTimeoutMs);
    try {
      // A failed `connect` closes the connection it was given, which reaps the process.
      return await connect(await open(), {
        token: "stdio",
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      if (!timeout.aborted || signal.aborted) throw error;
      throw new ConnectError(
        "unreachable",
        `lume did not answer within ${helloTimeoutMs / 1000} seconds`,
      );
    }
  };

/**
 * Where a new thread's Session works: the T3 project folder on the host's own machine.
 *
 * How T3 should learn the target is open in lume. lume names its own machine's target by the
 * host name record it mints from the machine's short name, which this mirrors for the usual case;
 * a renamed machine or a remote target needs the host to report it.
 */
export function lumeCheckout(folder: string): SessionCheckout {
  const short = (NodeOS.hostname().split(".")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return { target: /^[a-z0-9]/.test(short) ? short : `host${short}`, folder };
}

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
