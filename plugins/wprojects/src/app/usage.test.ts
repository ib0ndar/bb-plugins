import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
it('does not request context or host usage limits in the app adapter',()=>{
 const adapter=readFileSync('src/bb-adapter-app.ts','utf8');
 expect(adapter).not.toMatch(/threads\.context\s*\(|system\.usageLimits\s*\(/);
});
