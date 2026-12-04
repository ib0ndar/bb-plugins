import { readTextCached } from "./file-cache";
import { basename } from "node:path";
import { z } from "zod";
import { cliText } from "./strings";

/** Safe boundary error: never includes the JSON document or Zod's raw issue dump. */
export class FileValidationError extends Error {}
const fieldPath = (parts: readonly PropertyKey[]) => parts.reduce<string>((out, part) =>
  typeof part === "number" ? `${out}[${part}]` : out ? `${out}.${String(part)}` : String(part), "") || "$";

export function fileError(file: string, error: unknown, prefix: readonly PropertyKey[] = []): FileValidationError {
  if (error instanceof FileValidationError) return error;
  const name = basename(file);
  if (error instanceof z.ZodError) {
    const lines = error.issues.slice(0, 20).map(issue => `${name}: ${fieldPath([...prefix, ...issue.path])}: ${issue.message}`);
    if (error.issues.length > 20) lines.push(`${name}: $: ${error.issues.length - 20} more invalid fields`);
    return new FileValidationError(lines.join("\n"));
  }
  const reason = error instanceof SyntaxError ? "Invalid JSON" :
    (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "File not found" : "Cannot read file";
  return new FileValidationError(`${name}: ${fieldPath(prefix)}: ${reason}`, { cause: error });
}

export async function readJson(file: string): Promise<unknown> {
  try { return JSON.parse(await readTextCached(file)); }
  catch (error) { throw fileError(file, error); }
}
export function parseFile<T>(schema: z.ZodType<T>, data: unknown, file: string, prefix: readonly PropertyKey[] = []): T {
  try { return schema.parse(data); }
  catch (error) { throw fileError(file, error, prefix); }
}
export const repairCatalog = (message: string) => `${message}\n${cliText("cli.profiles.repair")}`;
