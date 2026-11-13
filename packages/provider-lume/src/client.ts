import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { LumeSettings } from "./settings.ts";

export const lumeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("lume"),
  label: "lume",
  featured: false,
  badgeLabel: "Full access only",
  settingsSchema: LumeSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#18181B", dark: "#FAFAFA" },
    paths: [{ d: "M5 3h4v14h10v4H5z" }],
  },
});
