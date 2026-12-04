import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerServer } from "./register";
import {Outcomes} from "./outcomes";

// Frozen after B0. Registrations live in ./register (owned by P2).
export default async function plugin(bb: BbPluginApi): Promise<void> {
  await registerServer(bb, adapter=>new Outcomes(adapter,Date.now));
}
