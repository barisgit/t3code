import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { LumeSettings } from "./settings.ts";

export {
  changeLumePreset,
  describeLumeSelection,
  lumePickerCapabilities,
  normalizeLumeSelection,
  sentLumeSelection,
  switchLumeModel,
} from "./modelSelection.ts";

export const lumeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("lume"),
  label: "lume",
  featured: false,
  badgeLabel: "Full access only",
  settingsSchema: LumeSettings,
  icon: {
    viewBox: "0 0 32 32",
    fill: { light: "#18181B", dark: "#FAFAFA" },
    paths: [{ d: "M2 30V16a14 14 0 0 1 28 0v14H15l7-10V8l-10 4v8Z" }],
  },
});
