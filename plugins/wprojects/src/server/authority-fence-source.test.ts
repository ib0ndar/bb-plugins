import {expect,it} from 'vitest';
import {readFileSync,existsSync,readdirSync} from 'node:fs';
import * as ts from 'typescript';
const root=new URL('./',import.meta.url);
it('D2: all resolved marks and transition writes have one fenced choke point',()=>{
 const violations:string[]=[];
 for(const name of readdirSync(root).filter(n=>n.endsWith('.ts')&&!n.endsWith('.test.ts')&&!n.includes('fixture'))){
  const file=ts.createSourceFile(name,readFileSync(new URL(name,root),'utf8'),ts.ScriptTarget.Latest,true);
  // Follow transition-key aliases, including writes added in another module.
  const transitionNames=new Set<string>();
  const isTransition=(node:ts.Node|undefined):boolean=>!!node&&(
   ts.isCallExpression(node)&&node.expression.getText(file)==='transitionKey'||
   ts.isStringLiteral(node)&&node.text.startsWith('coordinator-transition:')||
   ts.isIdentifier(node)&&transitionNames.has(node.text));
  const collect=(node:ts.Node)=>{if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&isTransition(node.initializer))transitionNames.add(node.name.text);ts.forEachChild(node,collect);};
  collect(file);
  const visit=(node:ts.Node,owner='')=>{
   if((ts.isMethodDeclaration(node)||ts.isFunctionDeclaration(node))&&node.name)owner=node.name.getText(file);
   if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
    const method=node.expression.name.text;
    if(method==='reparentThread'&&!(name==='coordinator.ts'&&owner==='reparent'))violations.push(`${name}:${owner}:reparentThread`);
    if(method==='markResolved'&&!(name==='resolution.ts'&&owner==='mark'))violations.push(`${name}:${owner}:markResolved`);
    if(method==='patchMetadata'&&node.arguments[1]&&ts.isObjectLiteralExpression(node.arguments[1])&&node.arguments[1].properties.some(p=>ts.isPropertyAssignment(p)&&p.name.getText(file)==='resolved'&&p.initializer.kind===ts.SyntaxKind.TrueKeyword)&&!(name==='resolution.ts'&&owner==='mark'))violations.push(`${name}:${owner}:resolved:true`);
    if(method==='kvSet'&&isTransition(node.arguments[0])&&!(name==='coordinator.ts'&&owner==='transitionWrite'))violations.push(`${name}:${owner}:transition-write`);
   }
   ts.forEachChild(node,child=>visit(child,owner));
  };visit(file);
 }
 expect(violations).toEqual([]);
});
it('D2: REVOKERS enumerates transition, replacement, reparent, disable, resolve, archive and delete',async()=>{
 expect(existsSync(new URL('./authority-fence.ts',import.meta.url))).toBe(true);
 const path='./authority-fence';const module=await import(path) as {REVOKERS:readonly string[]};
 expect(module.REVOKERS).toEqual(['transition','replacement','reparent','disable','resolve','archive','delete']);
});

it('D2: core archive and delete observations are wired to the shared fence',()=>{
 const source=readFileSync(new URL('./register.ts',import.meta.url),'utf8');
 for(const event of ['thread.archived','thread.deleted'])expect(source).toContain(`bb.events.on('${event}',({thread})=>{fence.observed(thread.id);});`);
});
