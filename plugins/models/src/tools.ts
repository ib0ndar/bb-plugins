// Read-only agent tools for every thread (design D6). They never mutate the catalog or create threads.
import { z } from "zod";
import type { ModelsService } from "./service";
import { catalogView, nativeFlags, scopeOf } from "./views";

const MAX = 48_000;
const text = (value: unknown) => {
  const out = JSON.stringify(value);
  return out.length > MAX
    ? out.slice(0, MAX - 40) + `… [cut at ${MAX} characters]`
    : out;
};

export const catalogParameters = z
  .object({
    pack: z
      .string()
      .min(1)
      .optional()
      .describe("Pack to read; mirror mode has only `all`."),
  })
  .strict();
export const resolveParameters = z
  .object({
    card: z
      .string()
      .min(1)
      .optional()
      .describe("Card id; default: the scope's default card."),
    custom: z
      .object({
        providerId: z.string().min(1),
        model: z.string().min(1),
        effort: z.string().min(1).optional(),
        permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
      })
      .strict()
      .optional()
      .describe("A raw provider/model choice instead of a card."),
    effort: z
      .string()
      .min(1)
      .optional()
      .describe("Requested effort; clamped to the card's range."),
    serviceTier: z.string().min(1).optional(),
  })
  .strict();

export function catalogTool(service: ModelsService) {
  return async (
    args: z.output<typeof catalogParameters>,
    ctx: { projectId: string },
  ) => {
    try {
      const projectId = scopeOf(ctx.projectId);
      return text(
        catalogView(
          await service.effective({
            ...(projectId ? { projectId } : {}),
            ...(args.pack ? { pack: args.pack } : {}),
          }),
        ),
      );
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: (error as Error).message }],
        isError: true,
      };
    }
  };
}

export function resolveTool(service: ModelsService) {
  return async (
    args: z.output<typeof resolveParameters>,
    ctx: { projectId: string },
  ) => {
    if (args.card && args.custom)
      return {
        content: [
          {
            type: "text" as const,
            text: "Name a card or a custom choice, not both.",
          },
        ],
        isError: true,
      };
    const projectId = scopeOf(ctx.projectId);
    const result = await service.resolve({
      ...(projectId ? { projectId } : {}),
      ...args,
    });
    const first = result.candidates[0];
    return text({
      ...result,
      ...(first
        ? {
            nativeFlags: nativeFlags(first),
            note: "Values only: no thread was created. Managed WProjects threads delegate with wprojects_spawn profile: <card>.",
          }
        : {}),
    });
  };
}
