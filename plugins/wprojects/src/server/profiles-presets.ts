import lowCost from "./presets/low-cost.json";
import defaultPreset from "./presets/default.json";
import claude from "./presets/claude.json";
import gpt from "./presets/gpt.json";
import type { Profile } from "../profiles-types";

export const PRESET_NAMES = ["low-cost", "default", "claude", "gpt"] as const;
export const PRESET_DEFAULTS: Record<string, string> = { "low-cost": "general", default: "general", claude: "main", gpt: "general" };
export async function presetProfiles(name: string): Promise<Profile[]> {
  const preset = ({ "low-cost": lowCost, default: defaultPreset, claude, gpt } as Record<string, unknown>)[name];
  if (preset) return structuredClone(preset) as Profile[];
  throw new Error("Unknown profiles preset");
}
