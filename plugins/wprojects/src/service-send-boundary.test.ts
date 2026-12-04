import { readdirSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
function sources(dir:string):string[]{return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?sources(join(dir,e.name)):/\.tsx?$/.test(e.name)&&!e.name.includes('.test.')?[join(dir,e.name)]:[]);}
function calls(text:string){
 const file=ts.createSourceFile('source.ts',text,ts.ScriptTarget.Latest,true),hits:string[]=[];
 function visit(node:ts.Node){
  if(ts.isCallExpression(node)){
   const target=node.expression.getText(file);
   if(target==='bb.sdk.threads.send'||target==='bb.sdk.threads.spawn'){
    let parent:ts.Node|undefined=node.parent,owner='';
    while(parent){if((ts.isFunctionDeclaration(parent)||ts.isMethodDeclaration(parent))&&parent.name){owner=parent.name.getText(file);break;}parent=parent.parent;}
    hits.push(target+':'+owner);
   }
  }ts.forEachChild(node,visit);
 }visit(file);return hits;
}
it('keeps SDK sends in typed functions and the three established spawn paths',()=>{
 const hits=sources(import.meta.dirname).flatMap(path=>calls(readFileSync(path,'utf8')).map(hit=>basename(path)+':'+hit));
 expect(hits.sort()).toEqual([
  'bb-adapter-server.ts:bb.sdk.threads.send:sendOwnerVisible',
  'bb-adapter-server.ts:bb.sdk.threads.send:sendPlugin',
  'bb-adapter-server.ts:bb.sdk.threads.spawn:spawnChild',
  'bb-adapter-server.ts:bb.sdk.threads.spawn:createCoordinator',
 ].sort());
});
it('detects a deliberately added send or spawn outside the boundary',()=>{
 expect(calls('function bypass(){bb.sdk.threads.send({});bb.sdk.threads.spawn({prompt:"bad"});}')).toEqual(['bb.sdk.threads.send:bypass','bb.sdk.threads.spawn:bypass']);
});
