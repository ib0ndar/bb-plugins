import { readdirSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });
}

it('keeps experimental SDK imports inside the adapters', () => {
  const violations = sources(import.meta.dirname).filter(path => {
    if (['bb-adapter-app.ts', 'bb-adapter-server.ts'].includes(basename(path))) return false;
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    return file.statements.some(statement => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith('@get-bb/plugin-sdk')) return false;
      const bindings = statement.importClause?.namedBindings;
      return !!bindings && (ts.isNamespaceImport(bindings) || bindings.elements.some(element => (element.propertyName ?? element.name).text.startsWith('experimental_')));
    });
  });
  expect(violations).toEqual([]);
});

it('registers the owner-approved legacy header slot once in the app adapter',()=>{
  const hits=sources(import.meta.dirname).flatMap(path=>[...readFileSync(path,'utf8').matchAll(/\bexperimental_threadHeaderAction\b/g)].map(()=>basename(path)));
  expect(hits).toEqual(['bb-adapter-app.ts']);
});

function clearCalls(text: string): string[] {
  const file = ts.createSourceFile('clear.ts', text, ts.ScriptTarget.Latest, true), hits: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'bb.sdk.threads.clearContext') {
      let parent: ts.Node | undefined = node.parent;
      while (parent && !ts.isFunctionDeclaration(parent)) parent = parent.parent;
      hits.push(parent && ts.isFunctionDeclaration(parent) ? parent.name?.text ?? '' : '');
    }
    ts.forEachChild(node, visit);
  }
  visit(file); return hits;
}
it('routes every SDK clear through the one epoch wrapper', () => {
  const hits = sources(import.meta.dirname).flatMap(path => clearCalls(readFileSync(path, 'utf8')).map(owner => basename(path) + ':' + owner));
  expect(hits).toEqual(['bb-adapter-server.ts:clearContext']);
  expect(clearCalls('function bypass(){bb.sdk.threads.clearContext({});}')).toEqual(['bypass']);
});
