import { assert, describe, it } from "@effect/vitest";
import type { UserPart } from "@repo/data";
import { ConnectError } from "@repo/session-client";
import { MEDIA_READ_MAX_BYTES } from "@repo/session-model";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { INSTANCE_ID, layerTest, savedImage } from "./adapterHarness.testkit.ts";
import { makeLumeLink } from "./connection.ts";
import { TestLumeHost } from "./lumeHost.testkit.ts";
import { makeLumeTextGeneration } from "./textGeneration.ts";

const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "openai/plain" };
const cwd = "/workspace";

const connected = Effect.fnUntraced(function* (host: TestLumeHost) {
  const link = yield* Effect.acquireRelease(
    Effect.sync(() => makeLumeLink(host.connector, () => "")),
    (made) => Effect.promise(() => made.close()),
  );
  return yield* makeLumeTextGeneration(() => link.client());
});

const title = (generation: ProviderTextGeneration, selection = modelSelection) =>
  generation.generateThreadTitle({ cwd, message: "Fix the invoice", modelSelection: selection });

const encodeError = Schema.encodeSync(Schema.fromJsonString(TextGenerationError));
/** Neither what T3 logs nor what it sends a client holds the injected path. */
const assertNoPath = (error: TextGenerationError) => {
  assert.notInclude(Cause.pretty(Cause.fail(error)), "/private");
  assert.notInclude(encodeError(error), "/private");
};

describe("lume text generation", () => {
  it.effect.each<{
    readonly kind: string;
    readonly output: Record<string, string | boolean>;
    readonly run: (
      generation: ProviderTextGeneration,
    ) => Effect.Effect<unknown, TextGenerationError>;
    readonly expected: unknown;
  }>([
    {
      kind: "thread title",
      output: { title: '"Fix invoice totals"', needsRefinement: false },
      run: title,
      expected: { title: "Fix invoice totals" },
    },
    {
      kind: "branch name",
      output: { branch: "Fix Invoice Totals" },
      run: (generation) =>
        generation.generateBranchName({ cwd, message: "Fix the invoice", modelSelection }),
      expected: { branch: "fix-invoice-totals" },
    },
    {
      kind: "commit message",
      output: { subject: "Fix invoice totals.", body: " Rounds once. ", branch: "Fix Totals" },
      run: (generation) =>
        generation.generateCommitMessage({
          cwd,
          branch: "main",
          stagedSummary: "M invoice.ts",
          stagedPatch: "+round()",
          includeBranch: true,
          modelSelection,
        }),
      expected: {
        subject: "Fix invoice totals",
        body: "Rounds once.",
        branch: "feature/fix-totals",
      },
    },
    {
      kind: "pull request text",
      output: { title: "Fix invoice totals\nmore", body: " Rounds once. " },
      run: (generation) =>
        generation.generatePrContent({
          cwd,
          baseBranch: "main",
          headBranch: "fix",
          commitSummary: "Fix invoice totals",
          diffSummary: "1 file",
          diffPatch: "+round()",
          modelSelection,
        }),
      expected: { title: "Fix invoice totals", body: "Rounds once." },
    },
    {
      kind: "voice transcript cleanup",
      output: { transcription: "Fix the invoice." },
      run: (generation) =>
        generation.generateTranscriptionPostProcessing({
          cwd,
          prompt: "Clean up: um fix the invoice",
          modelSelection,
        }),
      expected: { transcription: "Fix the invoice." },
    },
  ])("writes a $kind in one model call, without a Session", ({ output, run, expected }) =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionReply = { ok: true, text: "", output };
      assert.deepEqual(yield* run(yield* connected(host)), expected);
      assert.equal(host.extensionCalls.length, 1);
      const [call] = host.extensionCalls;
      assert.deepEqual([call?.contract, call?.operation], ["ai", "generate"]);
      const input = call?.input as {
        readonly model: string;
        readonly messages: ReadonlyArray<{
          readonly id: string;
          readonly role: string;
          readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
        }>;
        readonly output: { readonly type: string; readonly properties: object };
      };
      assert.deepEqual(Object.keys(input).toSorted(), ["messages", "model", "output"]);
      assert.equal(input.model, "openai/plain");
      const [message, ...others] = input.messages;
      assert.deepEqual(others, []);
      assert.equal(message?.role, "user");
      assert.deepEqual(
        message?.content.map((part) => part.type),
        ["text"],
      );
      assert.include(message?.content[0]?.text.toLowerCase(), "invoice");
      assert.equal(input.output.type, "object");
      assert.includeMembers(Object.keys(input.output.properties), Object.keys(output));
      assert.deepEqual(host.opens, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("runs the picked level, and for Auto the model lume would open with", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionReply = { ok: true, output: { title: "Fix totals", needsRefinement: false } };
      host.roles = {
        roles: [],
        presets: [],
        preview: { preset: "lean", role: "scout", model: "anthropic/fast", thinking: "low" },
      };
      const generation = yield* connected(host);
      const thinking = [{ id: "thinking", value: "high" }];
      yield* title(generation, { ...modelSelection, options: thinking });
      // A custom model may carry its own level, which a picked one replaces.
      yield* title(generation, { ...modelSelection, model: "openai/plain#low" });
      yield* title(generation, {
        ...modelSelection,
        model: "openai/plain#low",
        options: thinking,
      });
      assert.deepEqual(host.previews, []);
      yield* title(generation, {
        ...modelSelection,
        model: "default",
        options: [{ id: "preset", value: "lean" }],
      });
      assert.deepEqual(host.previews, [{ preset: "lean" }]);
      assert.deepEqual(
        host.extensionCalls.map(({ input }) => (input as { readonly model: string }).model),
        ["openai/plain#high", "openai/plain#low", "openai/plain#high", "anthropic/fast#low"],
      );
      assert.deepEqual(host.opens, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails with the reason lume gives", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const generation = yield* connected(host);
      const failed = title(generation).pipe(Effect.flip);
      const detail = Effect.map(failed, (error) => {
        assert.equal(error.operation, "generateThreadTitle");
        return error.detail;
      });
      host.extensionFailure = { reason: "unavailable", message: "Nothing serves ai now." };
      // An automatic title would otherwise ask again twice.
      assert.isFalse((yield* failed).retryable);
      assert.equal(
        yield* detail,
        "This lume cannot generate text: its ai extension is missing or off. Update lume, turn the extension on, or choose another text generation model.",
      );
      host.extensionFailure = undefined;
      for (const reply of [
        { ok: true, text: "Fix totals" },
        { ok: true, output: { title: 1 } },
      ]) {
        host.extensionReply = reply;
        assert.equal(yield* detail, "lume returned invalid structured output.");
      }
      host.roles = { roles: [], presets: [] };
      assert.equal(
        yield* title(generation, { ...modelSelection, model: "default" }).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        ),
        "lume did not say which model Auto uses. Choose a lume model for text generation.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps lume's connection diagnostics out of its errors", () =>
    Effect.gen(function* () {
      const link = makeLumeLink(
        async () => {
          throw new ConnectError("unreachable", "its command did not start: /private/bin/lu");
        },
        () => "stderr: /private/project",
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => link.close()));
      const unreachable = yield* title(yield* makeLumeTextGeneration(() => link.client())).pipe(
        Effect.flip,
      );
      assert.equal(
        unreachable.detail,
        "lume is unreachable. Open a lume thread to see the reason.",
      );
      assert.isUndefined(unreachable.cause);

      const host = new TestLumeHost();
      host.extensionHold = new Promise(() => undefined);
      const waiting = yield* title(yield* connected(host)).pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => host.extensionCallsReach(1));
      yield* Effect.promise(() => host.dropConnection());
      const lost = yield* Fiber.join(waiting);
      assert.equal(lost.detail, "The connection to lume failed during text generation.");
      assert.isUndefined(lost.cause);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const general =
    "lume could not generate the text. Try again, or choose another text generation model.";
  it.effect.each([
    { kind: "quota", retryable: false, detail: "The quota of lume's provider account is used up." },
    {
      kind: "rate_limit",
      retryable: true,
      detail: "lume's provider is limiting requests. Try again later.",
    },
    {
      kind: "auth",
      retryable: false,
      detail: "lume's provider refused the sign-in, or there is none. Sign in to it in lume.",
    },
    {
      kind: "invalid_request",
      retryable: false,
      detail:
        "The request was rejected. Check that lume offers the chosen text generation model and thinking level.",
    },
    {
      kind: "overflow",
      retryable: false,
      detail: "The request is too large for the chosen text generation model.",
    },
    { kind: "aborted", retryable: false, detail: "lume cancelled the text generation request." },
    { kind: "provider", retryable: true, detail: general },
  ])("words a $kind failure itself and passes no text of lume's on", (expected) =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const { kind, retryable, detail } = expected;
      const message = "ENOENT: /private/project/key";
      host.extensionReply = { ok: false, error: { kind, message, retryable } };
      const error = yield* title(yield* connected(host)).pipe(Effect.flip);
      assert.deepEqual([error.detail, error.retryable], [detail, retryable]);
      assertNoPath(error);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("passes no text of a refused or malformed call on", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const generation = yield* connected(host);
      const message = "ai.generate: ENOENT: /private/project/key";
      for (const reason of ["failed", "invalid-input", "unavailable"] as const) {
        host.extensionFailure = { reason, message };
        const error = yield* title(generation).pipe(Effect.flip);
        if (reason !== "unavailable") assert.equal(error.detail, general);
        assertNoPath(error);
      }
      host.extensionFailure = undefined;
      host.extensionReply = { ok: false, error: message };
      assertNoPath(yield* title(generation).pipe(Effect.flip));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends attached images in order, and only describes one it cannot send", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionReply = { ok: true, output: { branch: "fix-it" } };
      const generation = yield* connected(host);
      const file = {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      } as const;
      const sent = Effect.fnUntraced(function* (attachments: ReadonlyArray<ChatAttachment>) {
        yield* generation.generateBranchName({
          cwd,
          message: "Fix it",
          modelSelection,
          attachments,
        });
        const { messages } = host.extensionCalls.at(-1)!.input as {
          readonly messages: ReadonlyArray<{ readonly content: ReadonlyArray<UserPart> }>;
        };
        const [text, ...images] = messages[0]!.content;
        assert.equal(text?.type, "text");
        for (const { name } of attachments) assert.include(JSON.stringify(text), name);
        return images;
      });
      const first = yield* savedImage("first", 3);
      const second = yield* savedImage("second", 6);
      const part = (url: string): UserPart => ({ type: "image", mediaType: "image/png", url });
      assert.deepEqual(yield* sent([first, file, second]), [
        part("data:image/png;base64,AAAA"),
        part("data:image/png;base64,AAAAAAAA"),
      ]);
      // Fits a frame by itself, but not beside the prompt and schema.
      const edge = yield* savedImage("edge", MEDIA_READ_MAX_BYTES);
      assert.deepEqual(yield* sent([edge]), []);
      assert.deepEqual(yield* sent([first, edge]), [part("data:image/png;base64,AAAA")]);
      assert.deepEqual(yield* sent([{ ...first, id: "gone", name: "gone.png" }, first]), [
        part("data:image/png;base64,AAAA"),
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { responseTimeout: "5 seconds", detail: "Timed out after 5 seconds." },
    { responseTimeout: undefined, detail: "lume request timed out." },
  ] as const)("cancels lume's call when it ends: $detail", ({ responseTimeout, detail }) =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionHold = new Promise(() => undefined);
      const generation = yield* connected(host);
      const failed = yield* generation
        .generateBranchName({ cwd, message: "Fix it", modelSelection, responseTimeout })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => host.extensionCallsReach(1));
      yield* TestClock.adjust(responseTimeout ?? "3 minutes");
      assert.equal((yield* Fiber.join(failed)).detail, detail);
      yield* cancelled(host);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels lume's call when T3 stops waiting for it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionHold = new Promise(() => undefined);
      const waiting = yield* title(yield* connected(host)).pipe(Effect.forkScoped);
      yield* Effect.promise(() => host.extensionCallsReach(1));
      yield* Fiber.interrupt(waiting);
      yield* cancelled(host);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not claim to investigate a checkout for a review guide", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const error = yield* (yield* connected(host))
        .generateReviewGuide({
          cwd,
          projectCwd: cwd,
          number: 1,
          title: "Fix",
          description: "",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection,
        })
        .pipe(Effect.flip);
      assert.include(error.detail, "lume cannot investigate a checkout read-only");
      assert.deepEqual(host.extensionCalls, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

/** Resolves once the host saw its latest extension call cancelled. */
const cancelled = (host: TestLumeHost) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const signal = host.extensionSignal!;
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
