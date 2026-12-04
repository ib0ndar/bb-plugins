import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const NODE = new Set(builtinModules.flatMap(name => [name, 'node:' + name]));

/** Value imports, re-exports and literal dynamic imports of one module; type-only ones are erased by the bundler. */
function specifiers(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true), found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      const typeOnly = !!clause && (clause.isTypeOnly || !clause.name && !!bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every(e => e.isTypeOnly));
      if (!typeOnly) found.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) found.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) found.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(file); return found;
}
function resolveLocal(from: string, spec: string): string | undefined {
  const base = join(dirname(from), spec);
  return [base, base + '.ts', base + '.tsx', join(base, 'index.ts'), join(base, 'index.tsx')].find(p => /\.tsx?$/.test(p) && existsSync(p));
}
/** Node builtins reachable from an entry, each with the import chain that reaches it. */
export function nodeImports(entry: string): string[] {
  const seen = new Set<string>(), hits: string[] = [], queue: [string, string[]][] = [[entry, []]];
  while (queue.length) {
    const [path, chain] = queue.shift()!;
    if (seen.has(path)) continue; seen.add(path);
    const here = [...chain, relative(import.meta.dirname, path)];
    for (const spec of specifiers(path)) {
      if (NODE.has(spec)) hits.push([...here, spec].join(' -> '));
      else if (spec.startsWith('.')) { const next = resolveLocal(path, spec); if (next) queue.push([next, here]); }
    }
  }
  return hits;
}

it('keeps every module the browser bundle reaches free of Node builtins', () => {
  expect(nodeImports(join(import.meta.dirname, 'app/index.ts'))).toEqual([]);
});
it('reports a Node builtin through the import chain that reaches it', () => {
  expect(nodeImports(join(import.meta.dirname, 'server/maintenance.ts'))).toContain('server/maintenance.ts -> node:async_hooks');
});
