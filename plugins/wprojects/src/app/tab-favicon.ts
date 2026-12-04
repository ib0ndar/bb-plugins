// Content-script custody: native links keep receiving bb href updates while overridden.
let current:string|null=null;
let update:((url:string|null)=>void)|undefined;
export function setTabFavicon(url:string|null){current=url;update?.(url);}
export function mountTabFavicon(){
 const link=document.createElement('link');link.rel='icon';link.dataset.wprojectsFavicon='';
 const native=new Map<HTMLLinkElement,string>();
 const restore=()=>{link.remove();for(const [node,rel] of native)node.setAttribute('rel',rel);native.clear();};
 const apply=(url:string|null)=>{
  if(!url){restore();return;}
  // Chromium can prefer a native size-specific icon even when our link is last.
  for(const node of Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))){
   if(node!==link){if(!native.has(node))native.set(node,node.rel);node.removeAttribute('rel');}
  }
  if(link.getAttribute('href')!==url)link.href=url;
  if(document.head.lastElementChild!==link)document.head.append(link);
 };
 const observer=new MutationObserver(()=>{if(current)apply(current);});
 observer.observe(document.head,{childList:true,subtree:true,attributes:true,attributeFilter:['rel','href']});
 update=apply;apply(current);
 return ()=>{observer.disconnect();if(update===apply)update=undefined;restore();};
}
