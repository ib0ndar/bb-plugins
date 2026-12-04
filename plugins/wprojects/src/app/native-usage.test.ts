import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
it('does not discover or poll Burn and Account Pooler for usage',()=>{
 const source=readFileSync('src/bb-adapter-app.ts','utf8');
 expect(source).not.toMatch(/plugins\.list\s*\(|pluginId\s*:\s*['"](?:burn|account-pool)['"]/);
});
