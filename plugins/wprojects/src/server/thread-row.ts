import type {ServerAdapter,ThreadRow} from '../types';
/** One-RPC host row for authority, membership and routing checks. Adapters
 * without the row port (test fakes, older hosts) fall back to the full read. */
export const threadRow=(a:Pick<ServerAdapter,'threadRow'|'getThread'>,id:string):Promise<ThreadRow|null>=>a.threadRow?a.threadRow(id):a.getThread(id);
