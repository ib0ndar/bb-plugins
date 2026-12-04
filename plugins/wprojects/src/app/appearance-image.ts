/** Normalize locally; only the bounded static PNG crosses RPC. */
export async function normalizeImage(file:File):Promise<string> {
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)) throw Error('Use a PNG, JPEG or WebP image.');
  if(file.size>5*1024*1024) throw Error('Choose an image under 5 MB.');
  const url=URL.createObjectURL(file);
  try {
    const image=new Image();image.src=url;
    try {await image.decode();} catch {throw Error('This image could not be opened. Choose another image.');}
    if(image.naturalWidth<1 || image.naturalHeight<1) throw Error('This image could not be opened. Choose another image.');
    try {
      const canvas=document.createElement('canvas');const ctx=canvas.getContext('2d');if(!ctx)throw Error();
      // High-entropy photos can exceed 32 KiB at 96px. Retry from the original,
      // preserving transparency/aspect ratio without cumulative resampling.
      for(const edge of [96,80,64,48,32]) {
        const scale=Math.min(1,edge/Math.max(image.naturalWidth,image.naturalHeight));
        if(!Number.isFinite(scale))throw Error();
        canvas.width=Math.max(1,Math.round(image.naturalWidth*scale));canvas.height=Math.max(1,Math.round(image.naturalHeight*scale));
        ctx.drawImage(image,0,0,canvas.width,canvas.height);
        const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'));
        if(!blob)throw Error();if(blob.size>32768)continue;
        return await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result as string);reader.onerror=()=>reject(Error());reader.readAsDataURL(blob);});
      }
      throw Error();
    } catch {throw Error('This image could not be resized. Choose another image.');}
  } finally {URL.revokeObjectURL(url);}
}
