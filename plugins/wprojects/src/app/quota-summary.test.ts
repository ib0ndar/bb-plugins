import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
it('does not request pooled resource measurements',()=>{
 expect(readFileSync('src/bb-adapter-app.ts','utf8')).not.toMatch(/provider-usage\.v1\.(listResources|getResource)/);
});
