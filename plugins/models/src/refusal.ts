// Why a catalog edit wrote nothing: the code (one of `models.v1`'s refusal codes), a message and code-specific detail.
// Its own module so the editor and the apply file check share it without an import cycle.
export type EditCode =
  | "revision-conflict"
  | "conflicts-unresolved"
  | "invalid"
  | "not-found"
  | "fork-required"
  | "in-use"
  | "local-conflict"
  | "template-conflict"
  | "pack-already-set"
  | "conflict"
  | "stale";
export class EditRefusal extends Error {
  constructor(
    readonly code: EditCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}
