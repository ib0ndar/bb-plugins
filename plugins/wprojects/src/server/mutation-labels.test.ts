import {readFileSync,readdirSync} from 'node:fs';
import ts from 'typescript';
import {expect,it} from 'vitest';
import {TOOL_NAMES} from '../types';
import classifications from './mutation-labels.json';

function labels(source:string,fileName='protocol.ts'){
 const file=ts.createSourceFile('source.ts',source,ts.ScriptTarget.Latest,true),found=new Set<string>();
 function visit(node:ts.Node){
  if(fileName==='protocol.ts'&&ts.isMethodDeclaration(node)){
   const method=node.name.getText(file),position=({write:2,mutate:2,threadWrite:2,mutateThread:2,profileWrite:2,globalProfileWrite:1,catalogWrite:2} as Record<string,number>)[method];
   if(position!==undefined&&node.parameters[position]?.initializer)found.add(node.parameters[position]!.initializer!.getText(file));
  }
  if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
   const name=node.expression.name.text;
   const position=({write:2,mutate:2,threadWrite:2,mutateThread:2,profileWrite:2,globalProfileWrite:1,catalogWrite:2} as Record<string,number>)[name];
   const receiver=node.expression.expression.getText(file);
   if(position!==undefined&&(receiver==='protocol'||receiver.endsWith('.protocol')||fileName==='protocol.ts'&&receiver==='this'))found.add(node.arguments[position]?.getText(file)??'<default>');
  }
  ts.forEachChild(node,visit);
 }
 visit(file);return [...found].sort();
}
function missing(values:string[]){return values.filter(label=>!(label in classifications));}
it('every discovered mutation label has an explicit semantic/no-op/non-state classification',()=>{
 const root=new URL('.',import.meta.url),values=new Set<string>();
 for(const name of readdirSync(root).filter(name=>name.endsWith('.ts')&&!name.endsWith('.test.ts')))
  for(const label of labels(readFileSync(new URL(name,root),'utf8'),name))values.add(label);
 for(const name of Object.values(TOOL_NAMES))values.add('tool:'+name);
 expect(missing([...values])).toEqual([]);
 expect(Object.values(classifications).every(value=>['semantic','no-op','non-state'].includes(value.class)&&!!value.effect&&!!value.publish)).toBe(true);
});
it('a new unclassified label fails the inventory gate',()=>{
 expect(missing(labels("protocol.write(['project:p'], job, 'new-unclassified-label')"))).toEqual(["'new-unclassified-label'"]);
});

it('a new default label is classified even when callers omit the argument',()=>{
 expect(missing(labels("class Protocol { write(keys, run, label='new-default') {} }"))).toEqual(["'new-default'"]);
});
