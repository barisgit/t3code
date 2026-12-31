import { assert, describe, it } from "@effect/vitest";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { INSTANCE_ID } from "./adapterHarness.testkit.ts";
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
  return makeLumeTextGeneration(() => link.client());
});

const title = (generation: ProviderTextGeneration, selection = modelSelection) =>
  generation.generateThreadTitle({ cwd, message: "Fix the invoice", modelSelection: selection });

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
        readonly prompt: string;
        readonly output: { readonly type: string; readonly properties: object };
      };
      assert.deepEqual(Object.keys(input).toSorted(), ["model", "output", "prompt"]);
      assert.equal(input.model, "openai/plain");
      assert.include(input.prompt.toLowerCase(), "invoice");
      assert.equal(input.output.type, "object");
      assert.includeMembers(Object.keys(input.output.properties), Object.keys(output));
      assert.deepEqual(host.opens, []);
    }).pipe(Effect.scoped),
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
    }).pipe(Effect.scoped),
  );

  it.effect("fails with the reason lume gives", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      const generation = yield* connected(host);
      const detail = title(generation).pipe(
        Effect.flip,
        Effect.map((error) => {
          assert.equal(error.operation, "generateThreadTitle");
          return error.detail;
        }),
      );
      host.extensionFailure = { reason: "unavailable", message: "Nothing serves ai now." };
      assert.equal(
        yield* detail,
        "This lume cannot generate text: its ai extension is missing or off. Update lume, turn the extension on, or choose another text generation model.",
      );
      host.extensionFailure = { reason: "invalid-input", message: "prompt: refused" };
      assert.equal(yield* detail, "lume refused the text generation request: prompt: refused");
      host.extensionFailure = undefined;
      host.extensionReply = {
        ok: false,
        error: { kind: "rate_limit", message: "Rate limited.", retryable: true },
      };
      assert.equal(yield* detail, "lume text generation failed: Rate limited.");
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
    }).pipe(Effect.scoped),
  );

  it.effect("says that lume is unreachable", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.refuseConnection = true;
      const error = yield* title(yield* connected(host)).pipe(Effect.flip);
      assert.include(error.detail, "lume is unreachable");
    }).pipe(Effect.scoped),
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
    }).pipe(Effect.scoped),
  );

  it.effect("cancels lume's call when T3 stops waiting for it", () =>
    Effect.gen(function* () {
      const host = new TestLumeHost();
      host.extensionHold = new Promise(() => undefined);
      const waiting = yield* title(yield* connected(host)).pipe(Effect.forkScoped);
      yield* Effect.promise(() => host.extensionCallsReach(1));
      yield* Fiber.interrupt(waiting);
      yield* cancelled(host);
    }).pipe(Effect.scoped),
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
    }).pipe(Effect.scoped),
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
