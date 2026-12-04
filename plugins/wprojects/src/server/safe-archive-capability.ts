// The source-defined native v1 response is diagnostic only, never execution admission.
import {z} from 'zod';
const diagnostic=z.object({safeArchive:z.object({version:z.literal(1),execution:z.literal('held'),ownerConfirmation:z.literal('unsupported'),sourceExclusion:z.literal('unsupported'),durableEffects:z.literal('unsupported')}).strict()}).strict();
export type ArchiveCapability = {status:'unavailable'|'unreadable'|'unsupported'} | {status:'held';diagnostic:z.infer<typeof diagnostic>['safeArchive']};
export function archiveCapability(raw:unknown):ArchiveCapability {
 const parsed=diagnostic.safeParse(raw);
 return parsed.success?{status:'held',diagnostic:parsed.data.safeArchive}:{status:'unsupported'};
}
