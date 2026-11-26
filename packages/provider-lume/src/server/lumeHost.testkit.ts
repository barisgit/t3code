import type { Json } from "@repo/data";
import { connect } from "@repo/session-client";
import {
  type AgentOpen,
  allScopes,
  type CatalogueModel,
  type RecoverOutcome,
  type RoleCatalogue,
  type RunningSelection,
  type SessionSelect,
  checkedEvents,
  type Delivery,
  type EventsOptions,
  type Session,
  type SessionCheckout,
  type SessionEvent,
  type SessionInfo,
  type Submission,
  UnservedFoldError,
} from "@repo/session-model";
import { EventLog, recordedAt } from "@repo/transcript/testing";
import { memoryPair, RemoteError } from "@repo/wire";
import { type Backend, serveConnection } from "@repo/wire/serve";
import { FakeBackend } from "@repo/wire/testing";

import type { LumeConnector } from "./connection.ts";

/** Wakes the readers waiting for the log to grow. */
class Feed {
  #wake: () => void = () => undefined;
  #next = new Promise<void>((wake) => {
    this.#wake = wake;
  });

  notify(): void {
    const wake = this.#wake;
    this.#next = new Promise<void>((next) => {
      this.#wake = next;
    });
    wake();
  }

  next(signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) return this.#next;
    return Promise.race([
      this.#next,
      new Promise<void>((wake) => {
        if (signal.aborted) wake();
        else signal.addEventListener("abort", () => wake(), { once: true });
      }),
    ]);
  }
}

export interface TestSend {
  readonly key: string;
  readonly item: string;
  readonly input: Json;
  readonly delivery: Delivery;
}

/**
 * One lume Session whose log a test writes with the transcript's `EventLog`, as a kernel would
 * record it; readers follow it as `events()`. It serves no fold, so the client folds the events.
 */
export class TestLumeSession {
  readonly log = new EventLog();
  readonly sends: Array<TestSend> = [];
  readonly aborted: Array<string> = [];
  readonly #feed = new Feed();
  readonly #readersMoved = new Feed();
  /** The `events()` readers following the log now. */
  readers = 0;
  readonly #abort = Promise.withResolvers<string>();
  /** The key of the first input whose run a reader aborted. */
  readonly firstAbort = this.#abort.promise;
  /** Set by a test: the next abort runs it (dropping the connection, say) and never answers. */
  abortDrops: (() => Promise<void>) | undefined;
  readonly #started = new Set<string>();
  /** What `info()` reports; a test sets `held` to hold the Session's run. */
  status: SessionInfo["status"] = "idle";
  /** What `running()` reports. */
  running: RunningSelection | undefined;
  readonly recovers: Array<"resume" | "cancel"> = [];
  readonly completions: Array<{ readonly wait: string; readonly value: Json }> = [];
  readonly cancels: Array<{ readonly call: string; readonly reason: string }> = [];
  /** The waits `ask` opened, by wait id: the run and Call key that answer them. */
  readonly #asked = new Map<string, { readonly item: string; readonly call: string }>();

  readonly id: string;
  readonly checkout: SessionCheckout | undefined;

  constructor(id: string, checkout: SessionCheckout | undefined) {
    this.id = id;
    this.checkout = checkout;
  }

  /** Writes to the log and wakes its readers. */
  write(write: (log: EventLog) => void): void {
    write(this.log);
    this.#feed.notify();
  }

  /** The run of the input sent under `key` starts. */
  start(key: string): string {
    const item = this.itemOf(key);
    this.#started.add(item);
    this.write((log) => log.start(item));
    return item;
  }

  /**
   * The run of `item` opens a wait Call `call` asking `meta`, as lume's `ask` tool does; returns
   * the wait's id.
   */
  ask(item: string, call: string, meta: Json, title = "Questions"): string {
    let id = "";
    this.write((log) => {
      log.wait(item, call, title);
      const at = log.events.findLastIndex((event) => event.type === "wait");
      const opened = log.events[at] as Extract<SessionEvent, { type: "wait" }>;
      // A wait id names its Session, which the wire checks a `complete` against.
      id = opened.wait.id.replace(/^[^#]*/, this.id);
      log.events[at] = { ...opened, wait: { ...opened.wait, id, session: this.id, meta } };
    });
    this.#asked.set(id, { item, call });
    return id;
  }

  /** Settles an asked wait's Call, its close naming the wait by the id `ask` gave it. */
  #settleAsked(wait: string, settled: Parameters<EventLog["settle"]>[2]): void {
    const asked = this.#asked.get(wait)!;
    this.#asked.delete(wait);
    this.write((log) => {
      log.settle(asked.item, asked.call, settled);
      const at = log.events.findLastIndex((event) => event.type === "wait-closed");
      const closed = log.events[at] as Extract<SessionEvent, { type: "wait-closed" }>;
      log.events[at] = { ...closed, waits: closed.waits.map((entry) => ({ ...entry, id: wait })) };
    });
  }

  /**
   * A `session` Call inside the tool Call `outer` of the run of `item` makes `child`, as an agent
   * tool's birth records it. The fixture log has no entry for it, so it rides a waiting mark.
   */
  bear(item: string, outer: string, child: string): void {
    this.write((log) => {
      log.mark("run.waiting", item);
      const seq = log.events.at(-1)!.seq;
      log.events.push({
        type: "call",
        seq,
        cursor: `${String(seq).padStart(16, "0")}.02`,
        call: {
          id: `${item}/${outer}/session`,
          kind: "session",
          key: `${item}/${outer}/session`,
          run: item,
          local: `${outer}/session`,
          in: `${item}/${outer}`,
          reportsTo: item,
          status: "done",
          child,
          born: true,
        },
      });
    });
  }

  itemOf(key: string): string {
    const sent = this.sends.find((send) => send.key === key);
    if (!sent) throw new Error(`Nothing was sent under ${key}`);
    return sent.item;
  }

  info(): SessionInfo {
    const last = this.log.events.at(-1);
    return {
      id: this.id,
      harness: { name: "agent", version: 1 },
      status: this.status,
      root: this.id,
      ancestors: [],
      children: 0,
      lastSeq: last?.seq ?? 0,
      updatedAt: recordedAt(0),
      pending: 0,
    };
  }

  async *events(options: EventsOptions = {}): AsyncGenerator<SessionEvent> {
    const { types, live } = checkedEvents({
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.types === undefined ? {} : { types: options.types }),
      ...(options.live === undefined ? {} : { live: options.live }),
    });
    const { after, signal } = options;
    // Live events reach only readers present when they are sent.
    const joined = this.log.events.length;
    this.readers += 1;
    this.#readersMoved.notify();
    try {
      yield* this.#read(after, types, live, signal, joined);
    } finally {
      this.readers -= 1;
      this.#readersMoved.notify();
    }
  }

  /** Resolves once no reader follows the log. */
  async unread(): Promise<void> {
    while (this.readers > 0) await this.#readersMoved.next(undefined);
  }

  async *#read(
    after: string | undefined,
    types: ReturnType<typeof checkedEvents>["types"],
    live: ReturnType<typeof checkedEvents>["live"],
    signal: AbortSignal | undefined,
    joined: number,
  ): AsyncGenerator<SessionEvent> {
    let position = 0;
    let caughtUp = false;
    // The signal's abort wakes `#feed.next`, so each pass rereads it.
    for (;;) {
      if (signal?.aborted === true) return;
      const event = this.log.events[position];
      if (event !== undefined) {
        position += 1;
        const recorded = "cursor" in event;
        const shown = recorded ? after === undefined || event.cursor > after : position > joined;
        if (shown && (types === undefined || types.has(event.type))) yield event;
        continue;
      }
      if (!caughtUp) {
        caughtUp = true;
        const head = this.log.events.findLast((logged) => "cursor" in logged);
        yield {
          type: "caught-up",
          seq: this.log.events.at(-1)?.seq ?? 0,
          ...(head !== undefined && "cursor" in head ? { head: head.cursor } : {}),
        };
        if (!live) return;
        continue;
      }
      await this.#feed.next(signal);
    }
  }

  handle(): Session<Json, Json> {
    const submission = (key: string): Submission<Json> => ({
      key,
      accepted: async () => {
        const item = this.itemOf(key);
        const sent = this.sends.find((send) => send.key === key)!;
        return { id: item, key, delivery: sent.delivery, duplicate: true };
      },
      result: () => new Promise<Json>(() => undefined),
      events: () => this.events({ live: false }),
      withdraw: async () => {
        const item = this.itemOf(key);
        if (this.#started.has(item)) return "already-consumed";
        this.write((log) => log.withdraw(item));
        return "withdrawn";
      },
      abort: async () => {
        const drop = this.abortDrops;
        if (drop !== undefined) {
          this.abortDrops = undefined;
          await drop();
          return new Promise<void>(() => undefined);
        }
        this.aborted.push(key);
        this.#abort.resolve(key);
      },
    });
    const unsupported = () => Promise.reject(new RemoteError("invalid", "Not in this test host."));
    return {
      id: this.id,
      info: async () => this.info(),
      send: (input, options = {}) => {
        const key = options.key ?? `key-${this.sends.length + 1}`;
        const delivery = options.delivery ?? "queue";
        let item = "";
        this.write((log) => {
          item = log.send(input, { key, delivery });
        });
        this.sends.push({ key, item, input, delivery });
        return submission(key);
      },
      submission,
      inbox: async () => [],
      waits: async () => [],
      complete: async (wait, value) => {
        this.completions.push({ wait, value });
        if (!this.#asked.has(wait)) return "no-such-wait";
        this.#settleAsked(wait, { status: "done", value });
        return "completed";
      },
      children: async () => [],
      history: async () => [],
      events: (options) => this.events(options),
      // eslint-disable-next-line require-yield -- the fake serves no folds, so the client folds events.
      watch: async function* (options) {
        throw new UnservedFoldError("unserved-fold", options.fold, options.version);
      },
      page: unsupported,
      running: async () => this.running,
      calls: async () => [],
      resolve: async () => "no-such-call",
      cancelCall: async (call, reason) => {
        this.cancels.push({ call, reason });
        const found = [...this.#asked].find(([, asked]) => `${asked.item}/${asked.call}` === call);
        if (!found) return "no-such-call";
        this.#settleAsked(found[0], { status: "cancelled" });
        return "cancelled";
      },
      stop: async () => undefined,
      recover: async (action): Promise<RecoverOutcome> => {
        this.recovers.push(action);
        if (this.status !== "held") return { status: "no-run" };
        this.status = "idle";
        return action === "cancel" ? { status: "cancelled" } : { status: "resumed" };
      },
      compact: async () => ({ status: "unsupported" }),
      fork: unsupported,
      abort: async () => undefined,
      close: async () => undefined,
    };
  }
}

/**
 * A lume host in memory for the provider's tests: its Sessions are `TestLumeSession`s, served over
 * the wire to a real `connect` through the adapter's connector seam. Everything else is the wire's
 * `FakeBackend`.
 */
export class TestLumeHost {
  readonly sessions = new Map<string, TestLumeSession>();
  readonly opens: Array<AgentOpen> = [];
  readonly extensionCalls: Array<{ contract: string; operation: string; input: Json }> = [];
  /** What an extension call answers: by default every MCP client server is served. */
  extensionReply: Json = { servers: [] };
  /** Set by a test: extension calls answer once it resolves. */
  extensionHold: Promise<void> | undefined;
  readonly #extensionCalled = new Feed();
  readonly selects: Array<SessionSelect> = [];
  /** The `models` host-data topic. */
  models: ReadonlyArray<CatalogueModel> = [];
  roles: RoleCatalogue = { roles: [], presets: [] };
  readonly #fake = new FakeBackend({});
  #closeLatest: (() => Promise<void>) | undefined;

  /** Adds a Session the host holds without a client having opened it, such as an agent's child. */
  add(id: string): TestLumeSession {
    const session = new TestLumeSession(id, undefined);
    this.sessions.set(id, session);
    return session;
  }

  session(id?: string): TestLumeSession {
    const session = id === undefined ? [...this.sessions.values()].at(-1) : this.sessions.get(id);
    if (!session) throw new Error(`No test Session ${id ?? ""}`);
    return session;
  }

  #known(id: string): TestLumeSession {
    const session = this.sessions.get(id);
    if (!session) throw new RemoteError("not-found", `No Session ${id}.`);
    return session;
  }

  readonly #sessions: Backend["sessions"] = {
    ...this.#fake.sessions,
    open: (async (options: AgentOpen) => {
      this.opens.push(options);
      if (options.id !== undefined) return this.#known(options.id).handle();
      const session = new TestLumeSession(`session-${this.sessions.size + 1}`, options.checkout);
      this.sessions.set(session.id, session);
      return session.handle();
    }) as unknown as Backend["sessions"]["open"],
    get: async (id) => this.#known(id).handle(),
    observe: async (id) => this.#known(id).handle(),
    info: async (id) => this.sessions.get(id)?.info(),
    select: async (options) => {
      this.#known(options.session);
      this.selects.push(options);
    },
  };

  readonly #host: NonNullable<Backend["host"]> = {
    list: async () => ({
      items: this.models.map((model) => ({
        topic: "models",
        key: `model:${model.ref}`,
        value: { kind: "model", ...model },
      })),
    }),
    // eslint-disable-next-line require-yield -- the test host's catalogue never changes.
    watch: async function* () {
      return;
    },
  };

  /** The preset each role catalogue read named. */
  readonly catalogueReads: Array<string | undefined> = [];

  readonly #roles: NonNullable<Backend["roles"]> = {
    catalogue: async (options) => {
      this.catalogueReads.push(options?.preset);
      return this.roles;
    },
  };

  readonly #extension: Backend["extension"] = {
    ...this.#fake.extension,
    call: async (contract, operation, input) => {
      this.extensionCalls.push({ contract, operation, input });
      this.#extensionCalled.notify();
      await this.extensionHold;
      return { value: this.extensionReply };
    },
  };

  readonly backend: Backend = new Proxy(this.#fake, {
    get: (target, property) => {
      if (property === "sessions") return this.#sessions;
      if (property === "extension") return this.#extension;
      if (property === "host") return this.#host;
      if (property === "roles") return this.#roles;
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  readonly connector: LumeConnector = async (signal) => {
    const [near, far] = memoryPair();
    serveConnection(far, {
      backend: this.backend,
      authenticate: async () => ({ scopes: [...allScopes], sessions: "all" }),
    });
    this.#closeLatest = () => far.close();
    return connect(near, { token: "test", signal });
  };

  /** Resolves once `count` extension calls arrived. */
  async extensionCallsReach(count: number): Promise<void> {
    while (this.extensionCalls.length < count) await this.#extensionCalled.next(undefined);
  }

  /** Ends the latest connection from the host's side, as a host that went away would. */
  dropConnection(): Promise<void> {
    return this.#closeLatest?.() ?? Promise.resolve();
  }
}
