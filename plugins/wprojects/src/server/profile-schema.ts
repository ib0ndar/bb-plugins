import { createHash } from "node:crypto";
import { z } from "zod";
import type { Profile } from "../profiles-types";

export const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const profileSchema = z.object({ serviceTier: z.string().min(1).optional(), id: slug.refine(id => id !== "custom", "Profile id custom is reserved for raw overrides"), name: z.string().min(1).max(200), recommendedUse: z.string().max(600),
  providerId: z.string().min(1), model: z.string().min(1),
  effort: z.object({ min: z.string().min(1), default: z.string().min(1), max: z.string().min(1) }).strict(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]), enabled: z.boolean(), fallback: z.array(slug).max(20),
  autoFallback: z.boolean().default(false), explicitOnly: z.boolean().default(false), maxConcurrent: z.number().int().nonnegative().optional() }).strict();
export const envelopeSchema = z.object({ version: z.literal(1), profiles: z.array(z.unknown()).max(20), default: slug,
  presets: z.array(z.object({ id: z.string(), version: z.number().int().positive(), appliedAt: z.string() }).strict()),
  minted: z.record(z.string(), z.object({ preset: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()) }).strict();
export const profilesSchema = envelopeSchema.extend({ profiles: z.array(profileSchema).max(20) }).superRefine((file, ctx) => {
  if (new Set(file.profiles.map(r => r.id)).size !== file.profiles.length) ctx.addIssue({ code: "custom", message: "Duplicate profile ids" });
});
export const profileHash = (row: Profile): string => {
  const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)])) : value;
  return createHash("sha256").update(JSON.stringify(stable(profileSchema.parse(row)))).digest("hex");
};
