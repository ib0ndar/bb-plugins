import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
const {data}=upgradeLab();const fixtures=JSON.parse(readFileSync(`${data}/long-history.json`));const out=process.argv[2];mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true});const findings=[];
for(const [size,viewport] of Object.entries({desktop:{width:1680,height:1000},mobile:{width:390,height:844}}))for(const theme of ['light','dark']){
 const context=await browser.newContext({viewport,colorScheme:theme});const page=await context.newPage();
 await page.addInitScript(theme=>localStorage.setItem('theme',theme),theme);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 for(const [kind,fixture] of [['long',fixtures[0]],['empty',fixtures[1]]]) {
  await page.goto(`${process.env.BB_SERVER_URL}/projects/${fixture.project}/threads/${fixture.thread}`);await page.waitForTimeout(1500);
  const skip=page.getByRole('button',{name:'Skip setup'});if(await skip.isVisible())await skip.click();
  await page.locator('.wp-threads-header').waitFor();
  if(!await page.locator('[data-testid="overview"]').isVisible())await page.locator('.wp-threads-header').click();
  await page.locator(kind==='empty'?'[data-testid="overview-empty"]':'[data-testid="row"], [data-testid="row-unverified"]').first().waitFor();
  if(kind==='long')await page.getByTestId('row').first().waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({path:`${out}/${kind}-${size}-${theme}.png`});
  if(kind==='long'){
    await page.route('**/api/v1/plugins/wprojects/rpc/taskGates',route=>route.abort());
    await page.getByTestId('banner-marks').waitFor({timeout:15000});
    await page.screenshot({path:`${out}/error-${size}-${theme}.png`});
    await page.unroute('**/api/v1/plugins/wprojects/rpc/taskGates');
  }
 }
 findings.push({size,theme,errors});await context.close();
}
writeFileSync(`${out}/findings.json`,JSON.stringify(findings,null,2));await browser.close();
