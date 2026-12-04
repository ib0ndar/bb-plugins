import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join,resolve,dirname} from 'node:path';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
// Static compiler check against THIS checkout's installed SDK. Must precede live.
export async function compileFixture(out){
 mkdirSync(out,{recursive:true});const require=createRequire(new URL('../../../package.json',import.meta.url));
 const ts=require('typescript'),sdk=join(dirname(dirname(require.resolve('@get-bb/plugin-sdk'))),'package.json');
 const files=['server.ts','app.tsx','bridge.ts','host.ts'].map(file=>resolve(import.meta.dirname,'fixtures/pending-proof',file));
 const options={noEmit:true,strict:true,skipLibCheck:true,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,jsx:ts.JsxEmit.ReactJSX,types:['node'],typeRoots:[resolve(import.meta.dirname,'../../../node_modules/@types')],allowImportingTsExtensions:true};
 const diagnostics=ts.getPreEmitDiagnostics(ts.createProgram(files,options));
 const output=ts.formatDiagnosticsWithColorAndContext(diagnostics,{getCanonicalFileName:x=>x,getCurrentDirectory:()=>process.cwd(),getNewLine:()=> '\n'});
 writeFileSync(join(out,'fixture-compile.log'),output+'\nexit '+(diagnostics.length?1:0)+'\n');
 writeFileSync(join(out,'fixture-compile.json'),JSON.stringify({sdk:JSON.parse(readFileSync(sdk,'utf8')).version,typescript:ts.version,files,diagnostics:diagnostics.length},null,2));
 assert.equal(diagnostics.length,0,'Fixture must compile against installed SDK before live');
}
if(process.argv[1]===new URL(import.meta.url).pathname)await compileFixture(process.argv[2]);
