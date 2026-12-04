import { z } from "zod";

// Parent ids identify read-only observations, never local mutation targets.
export const localAccountIdSchema = z
  .string()
  .refine((id) => !id.startsWith("parent:"), {
    message: "This account is managed on the parent pool; change it there.",
    abort: true,
  })
  .pipe(z.string().uuid());
