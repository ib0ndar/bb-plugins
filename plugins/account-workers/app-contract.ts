import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const choiceSchema = z
  .object({
    agentHostId: z.string(),
    agentHostName: z.string(),
    workspaceHostId: z.string(),
    workspaceHostName: z.string(),
    root: z.string(),
    disabledReason: z.string().nullable(),
  })
  .strict();
export type WorkerChoice = z.infer<typeof choiceSchema>;

export const accountWorkersAppContract = defineRpcContract({
  choices: {
    input: z.object({ projectId: z.string().min(1) }).strict(),
    output: z.object({ choices: z.array(choiceSchema) }).strict(),
  },
});
