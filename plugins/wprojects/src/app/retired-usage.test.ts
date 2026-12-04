import { expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

it('has no production imports of retired usage modules',()=>{
  const walk=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(dir,e.name)):[join(dir,e.name)]);
  const files=walk('src').filter(f=>/\.tsx?$/.test(f)&&!f.includes('.test.')&&!f.endsWith('test-utils.tsx')&&!/\/(Usage|usage-format|quota-summary|native-usage-contract)\.tsx?$/.test(f));
  const matches=files.filter(f=>/from\s+['"][^'"]*(?:\/Usage|usage-format|quota-summary|native-usage-contract)['"]|import\s+['"][^'"]*usage\.css['"]/.test(readFileSync(f,'utf8')));
  expect(matches).toEqual([]);
});
