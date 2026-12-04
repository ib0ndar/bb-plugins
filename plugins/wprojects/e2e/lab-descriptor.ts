// Lab e2e reads WProjects deliveries the way the plugin does: verified with the plugin's per-install key, read from the
// isolated lab's own plugin KV (never daily's). Until the plugin has written its key, nothing verifies and probes keep polling.
import {DatabaseSync} from 'node:sqlite';
import {DELIVERY_KEY_KV,deliveryDescriptor as verified,descriptorPart as signed,useDeliveryKey} from '../src/server/delivery-descriptor.ts';
import {requireLabEndpoints} from './safety.ts';

let loaded=false;
function labKey():boolean {
  if(loaded)return true;
  requireLabEndpoints(process.env);
  const data=process.env.WPROJECTS_LAB_DATA;if(!data)throw new Error('WPROJECTS_LAB_DATA is required');
  const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
  try{
    const row=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(DELIVERY_KEY_KV) as {value?:string}|undefined;
    if(!row?.value)return false;
    useDeliveryKey(JSON.parse(row.value));loaded=true;return true;
  }finally{db.close();}
}
export function deliveryDescriptor(data:unknown){return labKey()?verified(data):undefined;}
export function descriptorPart(d:Parameters<typeof signed>[0]){if(!labKey())throw new Error('the lab WProjects has no delivery key yet');return signed(d);}
