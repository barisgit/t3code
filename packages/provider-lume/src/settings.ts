import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const LUME_STDIO_ENTRY: ReadonlyArray<string> = ["wire"];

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
    // The arguments that start lume's stdio entry, `lu wire`, which relays the host's Session
    // protocol on stdin and stdout; the launch sets the host composition (`LUME_RUNTIME=host`) it needs.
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
