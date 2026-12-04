import { expect, it, vi } from 'vitest';
import { projectRpc } from './rpc-project';
import type { ServerCtx } from './server-context';
it('omits unchanged images, returns changed revisions and isolates read errors',async()=>{
 const photo={version:2 as const,revision:'photo-one',visual:{kind:'image' as const,data:'data:image/png;base64,photo'}};
 const read=vi.fn(async(entity:{id:string})=>{if(entity.id==='bad')throw Error();return entity.id==='photo'?photo:{version:2 as const,revision:'new',visual:{kind:'default' as const}};});
 const rpc=projectRpc({shell:{appearances:{read}}} as unknown as ServerCtx);
 const entities=[{kind:'thread' as const,id:'photo'},{kind:'thread' as const,id:'changed'},{kind:'thread' as const,id:'bad'}];
 expect(await rpc.appearanceRead({entities:[...entities,entities[0]!],revisions:{'thread:photo':'photo-one','thread:changed':'old'}})).toEqual({records:{'thread:changed':{version:2,revision:'new',visual:{kind:'default'}}},errors:['thread:bad']});
 expect(read).toHaveBeenCalledTimes(3);
 expect((await rpc.appearanceRead({entities:[entities[0]!]})).records['thread:photo']).toBe(photo);
});
