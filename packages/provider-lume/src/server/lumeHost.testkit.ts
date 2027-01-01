import type { Json } from "@repo/data";
import { connect, ConnectError } from "@repo/session-client";
import {
  type AgentOpen,
  allScopes,
  type CallRecord,
  type CatalogueModel,
  type CompactOptions,
  type CompactResult,
  type RecoverOutcome,
  type RoleCatalogue,
  RUNNING_OUTPUT_BYTES,
  type RunningSelection,
  type SessionSelect,
  checkedEvents,
  type Delivery,
  type EventsOptions,
  type HostDataItem,
  type Session,
  type NamedCheckout,
  type OperationFailure,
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

const isOpenCall = ({ status }: CallRecord) => status === "running" || status === "waiting";

/** Refuses a prompt's `context` as lume does: unknown to an older host, text beside a user prompt. */
const checkedContext = (input: Json, taken: boolean): void => {
  if (typeof input !== "object" || input === null || !("prompt" in input)) return;
  const { prompt, context } = input as { readonly [field: string]: Json };
  if (context === undefined) return;
  if (!taken) throw new RemoteError("invalid", "A host prompt has no switch `context`");
  const role = typeof prompt === "object" && prompt && "role" in prompt ? prompt["role"] : "user";
  if (typeof context !== "string" || role !== "user")
    throw new RemoteError("invalid", "`context` is text beside a user prompt");
};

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
  /** The keys whose runs were aborted, and `*` for an abort of whatever ran. */
  readonly aborted: Array<string> = [];
  readonly #feed = new Feed();
  readonly #readersMoved = new Feed();
  /** The `events()` readers following the log now. */
  readers = 0;
  watchHold?: Promise<void> | undefined;
  readonly #abort = Promise.withResolvers<string>();
  /** The key of the first input whose run a reader aborted. */
  readonly firstAbort = this.#abort.promise;
  /** Set by a test: the next abort runs it (dropping the connection, say) and never answers. */
  abortDrops: (() => Promise<void>) | undefined;
  /**
   * Set by a test: the next send runs `drop` (dropping the connection, say) and never answers,
   * after admitting the input when `admitted`, before lume saw it otherwise.
   */
  sendDrops:
    | { readonly admitted: boolean; readonly drop: (key: string) => Promise<void> }
    | undefined;
  /** Set by a test: what reading the inbox fails with. */
  refuseInbox: Error | undefined;
  /** The handles clients opened, and those of them not given back. */
  opened = 0;
  handles = 0;
  readonly #started = new Set<string>();
  /** What `info()` reports; a test sets `held` to hold the Session's run. */
  status: SessionInfo["status"] = "idle";
  /** Why lume says a held run needs a person; a run it may resume by itself has none. */
  heldReason: string | undefined;
  /** What `running()` reports. */
  running: RunningSelection | undefined;
  readonly recovers: Array<"resume" | "cancel"> = [];
  readonly #recover = Promise.withResolvers<void>();
  /** Resolves once lume took a decision on a held run. */
  readonly firstRecover = this.#recover.promise;
  /** The reasons the Session and the agents it owns were stopped with. */
  readonly stops: Array<string> = [];
  /** Set by a test: how many `stop` and unkeyed `abort` calls are refused first. */
  stopRefusals = 0;
  /** Set by a test: how many `recover` calls are refused first, as by another writer's lease. */
  recoverRefusals = 0;
  readonly #withdraw = Promise.withResolvers<void>();
  /** Resolves once a reader asked to withdraw an input, sent or not. */
  readonly firstWithdraw = this.#withdraw.promise;
  readonly completions: Array<{ readonly wait: string; readonly value: Json }> = [];
  readonly cancels: Array<{ readonly call: string; readonly reason: string }> = [];
  /** What each running tool Call wrote so far, by Call id. */
  readonly #written = new Map<string, string>();
  /** Set by a test: a secret the host masks where a Call's output is read. */
  secret: { readonly text: string; readonly mask: string } | undefined;
  /** The Calls clients read by id. */
  readonly callReads: Array<string> = [];
  /** Set by a test: reads of a Call answer once it resolves. */
  callHold: Promise<void> | undefined;
  readonly compacts: Array<CompactOptions> = [];
  /** Set by a test: what a compaction answers, or the error it is refused with. */
  compactReply: CompactResult | Error = { status: "unsupported" };
  inboxReads = 0;
  readonly compactions: Array<{ readonly key: string; readonly item: string }> = [];
  /** Set by a test: a compaction waits behind another run, or runs until it is ended. */
  compactHold: "queued" | "running" | undefined;
  /** The waits `ask` opened, by wait id: the run and Call key that answer them. */
  readonly #asked = new Map<string, { readonly item: string; readonly call: string }>();

  readonly id: string;
  readonly checkout: NamedCheckout | undefined;
  readonly startPreset: string | undefined;
  /** The host's: what clients asked of the Session. */
  readonly #asks: Feed;
  /** Keeps `history()` waiting while set. */
  historyHold: (() => Promise<void>) | undefined;
  /** Whether the host takes context beside a prompt. */
  readonly takesContext: () => boolean;

  constructor(
    id: string,
    checkout: NamedCheckout | undefined,
    startPreset?: string,
    asks = new Feed(),
    takesContext = () => false,
  ) {
    this.takesContext = takesContext;
    this.id = id;
    this.checkout = checkout;
    this.startPreset = startPreset;
    this.#asks = asks;
  }

  /** Writes to the log and wakes its readers. */
  write(write: (log: EventLog) => void): void {
    write(this.log);
    this.#feed.notify();
  }

  /** The running tool Call `call` writes `text`; without `live`, no reader is told it grew. */
  print(item: string, call: string, text: string, live = true): void {
    const id = `${item}/${call}`;
    const written = (this.#written.get(id) ?? "") + text;
    this.#written.set(id, written);
    if (live) this.write((log) => log.output(item, call, Buffer.byteLength(written)));
  }

  /** The latest record of the tool Call `id`, with what it wrote while it runs. */
  #call(id: string): CallRecord | undefined {
    const logged = this.log.events.findLast(
      (event): event is Extract<SessionEvent, { type: "call" }> =>
        event.type === "call" && event.call.id === id,
    );
    const written = this.#written.get(id);
    if (logged === undefined || !isOpenCall(logged.call) || written === undefined)
      return logged?.call;
    const all = Buffer.from(written);
    let text = written;
    if (all.length > RUNNING_OUTPUT_BYTES) {
      const end = all.subarray(-RUNNING_OUTPUT_BYTES);
      text = end.subarray(end.indexOf("\n") + 1).toString();
    }
    if (this.secret) text = text.replaceAll(this.secret.text, this.secret.mask);
    return { ...logged.call, output: { text, bytes: all.length } };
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

  /**
   * The run of `item` compacts the Session's context: a summary takes the place of the messages
   * `replace` names, except those it keeps as `kept`.
   */
  compactContext(
    item: string,
    replace: ReadonlyArray<string>,
    kept: ReadonlyArray<Json> = [],
  ): void {
    this.write((log) => {
      log.compaction(item, "summary");
      const last = log.events.at(-1) as Extract<SessionEvent, { type: "entry" }>;
      const data = { ...(last.entry.data as object), replace, with: kept } as unknown as Json;
      log.events[log.events.length - 1] = { ...last, entry: { ...last.entry, data } };
    });
  }

  /** Starts the compaction a test held in the queue. */
  startCompaction(): string {
    const { item } = this.compactions.at(-1)!;
    this.#started.add(item);
    this.write((log) => log.start(item));
    return item;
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
      ...(this.startPreset ? { meta: { preset: this.startPreset } } : {}),
      status: this.status,
      ...(this.heldReason === undefined ? {} : { heldReason: this.heldReason }),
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
      if (live && this.watchHold) await this.watchHold;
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

  async watched(): Promise<void> {
    while (this.readers === 0) await this.#readersMoved.next(undefined);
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
        const status = this.log.events.findLast((logged) => logged.type === "status")?.status;
        yield {
          type: "caught-up",
          seq: this.log.events.at(-1)?.seq ?? 0,
          ...(head !== undefined && "cursor" in head ? { head: head.cursor } : {}),
          // A host names the Session's status to a reader that joins after it changed.
          ...(live && status !== undefined ? { current: { status } } : {}),
        };
        if (!live) return;
        continue;
      }
      await this.#feed.next(signal);
    }
  }

  /** A handle a client opened, counted until it is given back. */
  open(): Session<Json, Json> {
    this.opened += 1;
    this.handles += 1;
    this.#asks.notify();
    const close = async () => {
      this.handles -= 1;
      this.#asks.notify();
    };
    return { ...this.handle(), close };
  }

  #refuseStop(): void {
    if (this.stopRefusals === 0) return;
    this.stopRefusals -= 1;
    this.#asks.notify();
    throw new RemoteError("invalid", "Another writer holds this Session.");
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
        this.#withdraw.resolve();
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
        this.#asks.notify();
      },
    });
    const unsupported = () => Promise.reject(new RemoteError("invalid", "Not in this test host."));
    return {
      id: this.id,
      info: async () => this.info(),
      send: (input, options = {}) => {
        checkedContext(input, this.takesContext());
        const key = options.key ?? `key-${this.sends.length + 1}`;
        const delivery = options.delivery ?? "queue";
        const drops = this.sendDrops;
        this.sendDrops = undefined;
        const lost = (): Submission<Json> => ({
          ...submission(key),
          accepted: async () => {
            await drops!.drop(key);
            return new Promise<never>(() => undefined);
          },
        });
        if (drops?.admitted === false) return lost();
        // As in lume, a key sent again names the first input.
        if (this.sends.some((send) => send.key === key)) return submission(key);
        let item = "";
        this.write((log) => {
          item = log.send(input, { key, delivery });
        });
        this.sends.push({ key, item, input, delivery });
        this.#asks.notify();
        return drops === undefined ? submission(key) : lost();
      },
      submission,
      inbox: async () => {
        this.inboxReads += 1;
        this.#asks.notify();
        if (this.refuseInbox) throw this.refuseInbox;
        const status = (item: string) =>
          this.#started.has(item) ? ("consumed" as const) : ("pending" as const);
        const compactions = this.compactions.map(({ key, item }) => ({
          id: item,
          key,
          from: "caller",
          at: recordedAt(0),
          status: status(item),
          kind: "compact" as const,
        }));
        const inputs = this.sends.map(({ key, item, input, delivery }) => ({
          id: item,
          key,
          from: "caller",
          at: recordedAt(0),
          status: status(item),
          kind: "input" as const,
          delivery,
          input,
          transport: "wire",
        }));
        return [...inputs, ...compactions];
      },
      waits: async () => [],
      complete: async (wait, value) => {
        this.completions.push({ wait, value });
        if (!this.#asked.has(wait)) return "no-such-wait";
        this.#settleAsked(wait, { status: "done", value });
        return "completed";
      },
      children: async () => [],
      history: async ({ after = 0, limit } = {}) => {
        await this.historyHold?.();
        return this.log.events
          .flatMap((event) =>
            event.type === "entry" && event.entry.seq > after ? [event.entry] : [],
          )
          .slice(0, limit);
      },
      events: (options) => this.events(options),
      // eslint-disable-next-line require-yield -- the fake serves no folds, so the client folds events.
      watch: async function* (options) {
        throw new UnservedFoldError("unserved-fold", options.fold, options.version);
      },
      page: unsupported,
      running: async () => this.running,
      calls: async ({ id } = {}) => {
        if (id === undefined) return [];
        this.callReads.push(id);
        this.#asks.notify();
        await this.callHold;
        const call = this.#call(id);
        return call === undefined ? [] : [call];
      },
      resolve: async () => "no-such-call",
      cancelCall: async (call, reason) => {
        this.cancels.push({ call, reason });
        const found = [...this.#asked].find(([, asked]) => `${asked.item}/${asked.call}` === call);
        if (found) {
          this.#settleAsked(found[0], { status: "cancelled" });
          return "cancelled";
        }
        const record = this.#call(call);
        if (record === undefined) return "no-such-call";
        if (!isOpenCall(record)) return "already-settled";
        this.write((log) => log.settle(record.run, record.local, { status: "cancelled" }));
        return "cancelled";
      },
      stop: async (reason) => {
        this.#refuseStop();
        this.stops.push(reason);
        this.#asks.notify();
      },
      recover: async (action): Promise<RecoverOutcome> => {
        if (this.recoverRefusals > 0) {
          this.recoverRefusals -= 1;
          throw new RemoteError("invalid", "Another writer holds this Session.");
        }
        this.recovers.push(action);
        this.#recover.resolve();
        if (this.status !== "held") return { status: "no-run" };
        this.status = "idle";
        return action === "cancel" ? { status: "cancelled" } : { status: "resumed" };
      },
      compact: async (options = {}) => {
        this.compacts.push(options);
        this.#asks.notify();
        if (this.compactReply instanceof Error) throw this.compactReply;
        const result = this.compactReply;
        if (result.status === "unsupported") return result;
        let item = "";
        this.write((log) => {
          item = log.compact();
          const at = log.events.findLastIndex((event) => event.type === "inbox");
          const asked = log.events[at] as Extract<SessionEvent, { type: "inbox" }>;
          if (options.key !== undefined)
            log.events[at] = { ...asked, item: { ...asked.item, key: options.key } };
          this.compactions.push({ key: options.key ?? "", item });
          if (this.compactHold === "queued") return;
          this.#started.add(item);
          log.start(item);
          if (this.compactHold === "running") return;
          if (result.status === "compacted") log.compaction(item, "summary");
          log.end(item, { value: result });
        });
        if (this.compactHold !== undefined) return new Promise<CompactResult>(() => undefined);
        return result;
      },
      fork: unsupported,
      abort: async () => {
        this.#refuseStop();
        this.aborted.push("*");
        this.#asks.notify();
      },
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
  readonly extensionCalls: Array<{
    contract: string;
    operation: string;
    input: Json;
    session: string | undefined;
  }> = [];
  /** What an extension call answers: by default every MCP client server is served. */
  extensionReply: Json = { servers: [] };
  /** Set by a test: why extension calls give no value. */
  extensionFailure: OperationFailure | undefined;
  /** The signal of the latest extension call, which aborts when its client cancels it. */
  extensionSignal: AbortSignal | undefined;
  /** The extension operations the host describes, as `contract.operation`. */
  extensionOperations: ReadonlyArray<string> = [];
  /** Whether the host takes context beside a prompt, which the lume in use today does not. */
  promptContext = false;
  /** Set by a test: model and role reads answer once it resolves. */
  catalogueHold: Promise<void> | undefined;
  /** Set by a test: what the host describes of itself answers once it resolves. */
  describeHold: Promise<void> | undefined;
  /** How often clients asked the host to describe itself. */
  describes = 0;
  /** Set by a test: extension calls answer once it resolves. */
  extensionHold: Promise<void> | undefined;
  watchHold?: Promise<void>;
  /** What clients asked of the host and its Sessions. */
  readonly #asks = new Feed();
  readonly selects: Array<SessionSelect> = [];
  refuseSelection?: (input: SessionSelect) => string | undefined;
  /** Set by a test: what an open fails with, if anything. */
  refuseOpen?: (options: AgentOpen) => Error | undefined;
  /** Set by a test: opens answer once it resolves. */
  openHold: Promise<void> | undefined;
  startPreset?: string;
  accounts: ReadonlyArray<HostDataItem> = [];
  accountsUnavailable = false;
  /** The page each account read asked for. */
  readonly accountReads: Array<string | undefined> = [];
  /** Set by a test: account reads answer once it resolves. */
  accountHold: Promise<void> | undefined;
  /** Set by a test: the page that follows an account page. */
  accountNext?: (page: string | undefined) => string | undefined;
  accountWatch?: NonNullable<Backend["host"]>["watch"];
  projectSkills?: (folder: string) => ReadonlyArray<string>;
  /** The `models` host-data topic. */
  models: ReadonlyArray<CatalogueModel> = [];
  providers: ReadonlyArray<HostDataItem> = [];
  roles: RoleCatalogue = { roles: [], presets: [] };
  /** The skills `skill.list` names without a Session, and for one. */
  skills: { user: ReadonlyArray<string>; session: ReadonlyArray<string> } = {
    user: [],
    session: [],
  };
  readonly #fake = new FakeBackend({});
  #closeLatest: (() => Promise<void>) | undefined;

  /** Adds a Session the host holds without a client having opened it, such as an agent's child. */
  add(id: string): TestLumeSession {
    const session = new TestLumeSession(
      id,
      undefined,
      undefined,
      this.#asks,
      () => this.promptContext,
    );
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
      this.#asks.notify();
      await this.openHold;
      const refusal = this.refuseOpen?.(options);
      if (refusal) throw refusal;
      if (options.id !== undefined) return this.#known(options.id).open();
      const session = new TestLumeSession(
        `session-${this.sessions.size + 1}`,
        options.checkout,
        this.startPreset,
        this.#asks,
        () => this.promptContext,
      );
      session.watchHold = this.watchHold;
      this.sessions.set(session.id, session);
      return session.open();
    }) as unknown as Backend["sessions"]["open"],
    get: async (id) => this.#known(id).handle(),
    observe: async (id) => this.#known(id).handle(),
    info: async (id) => this.sessions.get(id)?.info(),
    select: async (options) => {
      this.#known(options.session);
      const refusal = this.refuseSelection?.(options);
      if (refusal) throw new RemoteError("invalid", refusal);
      this.selects.push(options);
    },
  };

  readonly #host: NonNullable<Backend["host"]> = {
    list: async ({ topics, page }) => {
      const accounts = topics.includes("accounts");
      if (accounts) {
        this.accountReads.push(page);
        this.#asks.notify();
        await this.accountHold;
        if (this.accountsUnavailable) throw new RemoteError("unavailable", "offline");
      } else await this.catalogueHold;
      const next = accounts ? this.accountNext?.(page) : undefined;
      return {
        ...(this.accountWatch ? { cursor: "start" } : {}),
        ...(next === undefined ? {} : { next }),
        items: accounts
          ? this.accounts
          : [
              ...this.providers,
              ...this.models.map((model) => ({
                topic: "models",
                key: `model:${model.ref}`,
                value: { kind: "model", ...model },
              })),
            ],
      };
    },
    watch: (options) => this.accountWatch?.(options) ?? (async function* () {})(),
  };

  /** The preset each role catalogue read named. */
  readonly previews: Array<
    NonNullable<import("@repo/session-model").RoleCatalogueQuery["preview"]>
  > = [];
  readonly catalogueReads: Array<string | undefined> = [];

  readonly #roles: NonNullable<Backend["roles"]> = {
    catalogue: async (options) => {
      this.catalogueReads.push(options?.preset);
      if (options.preview) this.previews.push(options.preview);
      await this.catalogueHold;
      return this.roles;
    },
  };

  readonly #extension: Backend["extension"] = {
    ...this.#fake.extension,
    call: async (contract, operation, input, options) => {
      this.extensionCalls.push({ contract, operation, input, session: options?.session });
      this.extensionSignal = options?.signal;
      this.#asks.notify();
      await this.extensionHold;
      return this.extensionFailure === undefined
        ? { value: this.extensionReply }
        : { failed: this.extensionFailure };
    },
  };

  readonly #extensions: Backend["extensions"] = {
    ...this.#fake.extensions,
    describe: async () => {
      this.describes += 1;
      this.#asks.notify();
      await this.describeHold;
      return {
        ...(await this.#fake.extensions.describe()),
        ...(this.promptContext ? { promptContext: true as const } : {}),
        operations: this.extensionOperations.map((name) => {
          const [contract = "", operation = ""] = name.split(".");
          const schema = { jsonSchema: {} };
          return { contract, operation, scope: "host", input: schema, output: schema };
        }),
      };
    },
  };

  readonly #actions: Backend["actions"] = {
    ...this.#fake.actions,
    run: (name, input, options) => {
      if (name !== "skill.list") return this.#fake.actions.run(name, input, options);
      const checkout =
        typeof input === "object" && input && "checkout" in input ? input.checkout : undefined;
      const folder =
        typeof checkout === "object" && checkout && "folder" in checkout
          ? checkout.folder
          : undefined;
      if (typeof folder === "string" && !this.projectSkills)
        throw new RemoteError("invalid", `skill.list's input: Unrecognized key: "checkout"`);
      const names =
        options?.session !== undefined
          ? this.skills.session
          : typeof folder === "string"
            ? this.projectSkills!(folder)
            : this.skills.user;
      return {
        output: (async function* () {})(),
        result: Promise.resolve(names.map((skill) => ({ name: skill }))),
      };
    },
  };

  readonly backend: Backend = new Proxy(this.#fake, {
    get: (target, property) => {
      if (property === "sessions") return this.#sessions;
      if (property === "extension") return this.#extension;
      if (property === "extensions") return this.#extensions;
      if (property === "host") return this.#host;
      if (property === "roles") return this.#roles;
      if (property === "actions") return this.#actions;
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  refuseConnection = false;
  /** Set by a test: how many connects find the host away, which the link waits out. */
  away = 0;
  readonly #missed = Promise.withResolvers<void>();
  /** Resolves once a connect found the host away. */
  readonly firstMiss = this.#missed.promise;
  readonly connector: LumeConnector = async (signal) => {
    if (this.away > 0) {
      this.away -= 1;
      this.#missed.resolve();
      throw new ConnectError("unreachable", "The host is away");
    }
    if (this.refuseConnection) throw new ConnectError("version", "Incompatible protocol");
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
    await this.until(() => this.extensionCalls.length >= count);
  }

  /** The first thing `read` finds, looked for now and after each thing a client asks. */
  async until<A>(read: () => A): Promise<Exclude<A, undefined | false>> {
    for (;;) {
      const found = read();
      if (found !== undefined && found !== false) return found as Exclude<A, undefined | false>;
      await this.#asks.next(undefined);
    }
  }

  /** Ends the latest connection from the host's side, as a host that went away would. */
  dropConnection(): Promise<void> {
    return this.#closeLatest?.() ?? Promise.resolve();
  }
}
