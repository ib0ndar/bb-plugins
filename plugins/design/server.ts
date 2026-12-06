// The plugin is styles-only. BB requires a server entry in the manifest, so this one registers
// nothing and keeps no state.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default async function plugin(_bb: BbPluginApi) {}
