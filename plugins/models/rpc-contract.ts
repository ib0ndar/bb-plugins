// The RPC contract `models.v1` as a value shared by the server (`server.ts`) and the Models page (`app.tsx`): zod shapes
// only, no server code.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import {
  catalogInput,
  catalogOutput,
  editInput,
  effectiveInput,
  effectiveOutput,
  importConfirmInput,
  importConfirmOutput,
  importPreviewInput,
  importPreviewOutput,
  promotePreviewInput,
  mutationInputs,
  mutationOutput,
  promoteOutput,
  releaseInput,
  resolveInput,
  resolveOutput,
  revisionInput,
  revisionOutput,
  type MutationMethod,
} from "./src/contract";

const mutation = <M extends MutationMethod>(method: M) => ({
  input: mutationInputs[method],
  output: mutationOutput,
});
export const rpcContract = defineRpcContract({
  effective: { input: effectiveInput, output: effectiveOutput },
  resolve: { input: resolveInput, output: resolveOutput },
  revision: { input: revisionInput, output: revisionOutput },
  importPreview: { input: importPreviewInput, output: importPreviewOutput },
  catalog: { input: catalogInput, output: catalogOutput },
  promotePreview: { input: promotePreviewInput, output: promoteOutput },
  fork: mutation("fork"),
  revert: mutation("revert"),
  promoteRequest: {
    input: mutationInputs.promoteRequest,
    output: promoteOutput,
  },
  applyPack: mutation("applyPack"),
  acknowledgeGlobalChange: mutation("acknowledgeGlobalChange"),
  adopt: mutation("adopt"),
  // Owner operations: `client` callers only (the Models page).
  edit: { input: editInput, output: mutationOutput },
  importConfirm: { input: importConfirmInput, output: importConfirmOutput },
  releaseAuthority: { input: releaseInput, output: mutationOutput },
});
