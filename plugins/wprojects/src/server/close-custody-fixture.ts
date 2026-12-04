// Test support for coordinator closes (close-custody-check): a custody port that finds nothing and a minimal receipt.
import {CUSTODY_SOURCES,type CustodyReport,type CustodySubject} from './close-custody';

/** `custodyFacts` of a subtree with no live references; every source checked. */
export const cleanCustody=async(s:CustodySubject):Promise<CustodyReport>=>({subtree:[...s.members],checked:[...CUSTODY_SOURCES],hits:[],info:[],storageRoots:{},existing:{}});
/** Arguments a coordinator close adds: nothing shipped, no custody to name. */
export const CLOSE_RECEIPT={receipt:{none:'test close'}} as const;
