import type { ProfilesFile } from "../src/profiles-types.ts";

/** Isolate refusal diagnostics from the preceding live quick child. */
export function refusalProfilesFixture(file: ProfilesFile): ProfilesFile {
  const fixture = structuredClone(file);
  const quick = fixture.profiles.find(row => row.id === "quick");
  if (!quick) throw new Error("Refusal fixture requires quick");
  // Restore the demo's original zero cap: idle/busy transitions must not change
  // usable alternatives between the separate spawn and CLI dry-run reads.
  quick.maxConcurrent = 0;
  return fixture;
}
