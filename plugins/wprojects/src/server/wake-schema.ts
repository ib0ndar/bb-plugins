import { z } from "zod";

export const wakeSchema = z.object({ inMinutes: z.preprocess(v => typeof v === "string" && v.trim() !== "" ? Number(v) : v, z.number().int().min(1).max(1440)), note: z.string().trim().max(500).optional() }).strict();
