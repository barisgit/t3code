// Fakes for testing the wire without a host: a `Client`-shaped backend over in-memory Sessions.

export { type FakeAction, FakeBackend, type FakeBackendOptions } from "./fake-backend";
export type { FakeHarness, FakeRun, FakeSession } from "./fake-session";
