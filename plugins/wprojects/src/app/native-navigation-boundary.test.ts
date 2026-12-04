import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function componentSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return componentSources(path);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });
}

function usesNativeThreadNavigation(source: string): boolean {
  const file = ts.createSourceFile('component.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node: ts.Node): boolean => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'toThread') return true;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'toThread') return true;
    if (ts.isBindingElement(node)) {
      const name = node.propertyName ?? node.name;
      if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'toThread') return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(file);
}

it('rejects direct, aliased, bracket and destructured native navigation', () => {
  for (const source of ['nav.toThread(id)', 'const go = nav.toThread', "nav['toThread'](id)", 'const {toThread: go} = nav', 'const {toThread} = nav', "const {'toThread': go} = nav"]) {
    expect(usesNativeThreadNavigation(source), source).toBe(true);
  }
  expect(usesNativeThreadNavigation('const label = "toThread"')).toBe(false);
});

it('keeps native navigation inside the SDK adapter across component subfolders', () => {
  const violations = componentSources(import.meta.dirname).filter(path => usesNativeThreadNavigation(readFileSync(path, 'utf8')));
  expect(violations).toEqual([]);
});
