import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
    trustWorkspace: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Trust workspaces",
        description:
          "lume refuses to run in a workspace it does not trust; turn this on to trust every workspace T3 Code opens, with its configuration, extensions and MCP servers.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["commandPath", "trustWorkspace"] },
);
export type LumeSettings = typeof LumeSettings.Type;
