// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeImage } from './appearance-image';
afterEach(()=>vi.unstubAllGlobals());
function browser(fail=false) {
 const revoke=vi.fn();vi.stubGlobal('URL',{createObjectURL:vi.fn(()=> 'blob:test'),revokeObjectURL:revoke});
 vi.stubGlobal('Image',class {src='';naturalWidth=192;naturalHeight=48;decode(){return fail?Promise.reject(Error()):Promise.resolve();}});
 const draw=vi.fn();const canvas={width:0,height:0,getContext:()=>({drawImage:draw}),toBlob:(fn:(blob:Blob)=>void)=>fn(new Blob(['png'],{type:'image/png'}))};
 vi.spyOn(document,'createElement').mockImplementation(()=>canvas as any);
 return {revoke,canvas,draw};
}
afterEach(()=>vi.restoreAllMocks());
it('fits whole transparent canvas without cropping or upscaling and releases the URL',async()=>{
 const f=browser();expect(await normalizeImage(new File(['png'],'x.png',{type:'image/png'}))).toMatch(/^data:image\/png;base64,/);
 expect([f.canvas.width,f.canvas.height]).toEqual([96,24]);expect(f.draw).toHaveBeenCalledWith(expect.anything(),0,0,96,24);expect(f.revoke).toHaveBeenCalledWith('blob:test');
});
it('releases object URL on decode failure',async()=>{
 const f=browser(true);await expect(normalizeImage(new File(['bad'],'x.webp',{type:'image/webp'}))).rejects.toThrow('could not be opened');expect(f.revoke).toHaveBeenCalledOnce();
});
it('rejects unsupported and oversized files before decoding',async()=>{
 await expect(normalizeImage(new File(['gif'],'x.gif',{type:'image/gif'}))).rejects.toThrow('PNG, JPEG or WebP');
 await expect(normalizeImage(new File([new Uint8Array(5*1024*1024+1)],'x.jpg',{type:'image/jpeg'}))).rejects.toThrow('under 5 MB');
});

it('retries a photo at smaller dimensions when the first PNG exceeds the RPC limit',async()=>{
 const f=browser();const sizes:number[][]=[];f.canvas.toBlob=fn=>{sizes.push([f.canvas.width,f.canvas.height]);fn(new Blob([new Uint8Array(f.canvas.width>80?33000:16000)],{type:'image/png'}));};
 expect(await normalizeImage(new File(['photo'],'x.jpg',{type:'image/jpeg'}))).toMatch(/^data:image\/png;base64,/);
 expect(sizes).toEqual([[96,24],[80,20]]);expect(f.revoke).toHaveBeenCalledOnce();
});
