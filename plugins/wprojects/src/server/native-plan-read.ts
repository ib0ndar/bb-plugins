import type {ServerAdapter} from '../types';
import {todoPlanView} from '../app/thread-plans';

export interface NativePlanRead {plans:Record<string,unknown>;errors:Record<string,string>}

/** One plan read per thread, shared within one build. `settled` names archived threads: stock keeps no todos and no
 * pending interactions for them, so they get an empty view without a host read. */
export async function readNativePlans(adapter:ServerAdapter,ids:readonly string[],settled?:ReadonlyMap<string,string>):Promise<NativePlanRead>{
 const all=[...new Set(ids)],live=all.filter(id=>!settled?.has(id));
 const read:NativePlanRead=live.length?await adapter.readThreadPlans!(live).catch(()=>({plans:{},errors:Object.fromEntries(live.map(id=>[id,'plan-unavailable']))})):{plans:{},errors:{}};
 const plans:NativePlanRead['plans']={};
 for(const id of all)if(settled?.has(id))plans[id]=todoPlanView(id,null,[]);else if(id in read.plans)plans[id]=read.plans[id];
 return {plans,errors:read.errors};
}
