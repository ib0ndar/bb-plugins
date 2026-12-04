import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('keeps native thread navigation inside the adapter', () => {
  const dir = join(process.cwd(), 'src/app');
  const files = (path:string):string[] => readdirSync(path, {withFileTypes:true}).flatMap(entry => {
    const child=join(path,entry.name);
    if(entry.isDirectory()) return files(child);
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [child] : [];
  });
  const violations = files(dir).filter(path => /\btoThread\b/.test(readFileSync(path,'utf8')));
  expect(violations).toEqual([]);
});
