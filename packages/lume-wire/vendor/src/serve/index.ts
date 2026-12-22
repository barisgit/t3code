// The server's side of the wire, over any `Client`-shaped backend: `dispatch` answers one request
// for a principal, `serveConnection` serves one connection. The server supplies a host as the
// backend; tests supply a fake.

export type { AccountsBackend } from "./accounts";
export {
	type Backend,
	type DispatchConnection,
	type Dispatched,
	dispatch,
	type Principal,
} from "./dispatch";
export {
	type ConnectionLimits,
	connectionLimits,
	PREAUTH_FRAME_BYTES,
	type ServeOptions,
	serveConnection,
} from "./serve";
