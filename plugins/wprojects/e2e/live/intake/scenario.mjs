// Scenario 1 ported from thr_2sed76h7vi / 7ebe584d, without custody-scenario dispatch.
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {readFileSync,realpathSync} from 'node:fs';
import {openFixture} from './pending-send-driver.mjs';
import {admissionScenario} from './pending-send-intake-driver.mjs';
import {verifySource,assertPackageBinding,finalFreeze} from './pending-send-binding.mjs';
import {verifyAssets,installedAssets} from '../harness.mjs';
import {chromium} from 'playwright';
export async function scenario(out){
 const fixture=openFixture(out);let browser,context;
 try{
  const source=verifySource(process.env.WPROJECTS_PENDING_CORE_SOURCE,finalFreeze.finalSourceSha);
  const prefix=resolve(process.env.WPROJECTS_LAB_BB_MODULES,'..'),manifest=JSON.parse(readFileSync(join(prefix,'bb-fork-build.json')));
  const binding=assertPackageBinding(manifest,readFileSync(fixture.evidence.identity.entry),fixture.evidence.identity.hash);
  fixture.note('immutable package',{source,binding});
  // Bind this claim to the real host completion response from preparation.
  const install=JSON.parse(readFileSync(process.env.WPROJECTS_LIVE_INSTALL_RECEIPT));assert.equal(install.ok,true);assert.equal(install.plugin.id,'pending-proof');assert.equal(realpathSync(install.plugin.rootDir),realpathSync(process.env.WPROJECTS_LIVE_FIXTURE));
  fixture.note('manifest validation',{method:'real host plugin install (pluginPackageJsonSchema)',manifest:JSON.parse(readFileSync(new URL('./fixtures/pending-proof/package.json',import.meta.url)))});
  browser=await chromium.launch({executablePath:process.env.WPROJECTS_PENDING_CHROME??'/opt/google/chrome/chrome',headless:true});
  context=await browser.newContext({viewport:{width:1600,height:1000}});context.setDefaultTimeout(30000);await context.tracing.start({screenshots:true,snapshots:true});
  const page=await context.newPage();await page.goto(process.env.BB_SERVER_URL);
  const installed=fixture.lab.json(['plugin','list','--json'],fixture.project).plugins;
  const proof=installed.find(plugin=>plugin.id==='pending-proof');assert.equal(proof?.status,'running');
  assert.equal(realpathSync(proof.rootDir),realpathSync(process.env.WPROJECTS_LIVE_FIXTURE));assert(proof.app?.bundle,'Fixture app bundle missing');
  const plugins=installedAssets(installed,{roots:[process.env.WPROJECTS_LAB_BB_MODULES,process.env.WPROJECTS_LIVE_FIXTURE]});
  fixture.note('installed plugin asset provenance',installed.filter(plugin=>plugin.app?.bundle).map(({id,rootDir,app})=>({id,rootDir,bundle:app.bundle})));
  fixture.note('served assets',await verifyAssets(page,{base:process.env.BB_SERVER_URL,core:join(prefix,'node_modules/bb-app/app/dist'),plugins}));
  const version=await page.request.get(process.env.BB_SERVER_URL+'/api/v1/system/version');assert(version.ok());assert.equal((await version.json()).currentVersion,manifest.version);
  await page.getByRole('button',{name:'Skip setup',exact:true}).click();
  await page.close();
  await admissionScenario(context,fixture,'native','embedded');fixture.evidence.phases.admission={checked:true};
 }catch(e){fixture.evidence.errors.push(String(e.stack??e));throw e;}
 finally{
  try{if(context)await context.tracing.stop({path:join(out,'chrome-trace.zip')});}
  finally{await browser?.close();fixture.save();fixture.db.close();}
 }
}
