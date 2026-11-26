import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const LUME_STDIO_ENTRY: ReadonlyArray<string> = ["serve", "--stdio"];

export const LumeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    commandPath: makeBinaryPathSetting("lu").pipe(
      Schema.annotateKey({
        title: "Executable path",
        description: "Path to the lume CLI. Uses your existing lume configuration and login.",
        providerSettingsForm: { placeholder: "lu", clearWhenEmpty: "omit" },
      }),
    ),
    // The arguments that start lume's stdio entry, which serves the Session API on stdin and stdout.
    // The entry's name is still open in lume; the default follows it once settled.
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed(LUME_STDIO_ENTRY)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["commandPath"] },
);
export type LumeSettings = typeof LumeSettings.Type;
