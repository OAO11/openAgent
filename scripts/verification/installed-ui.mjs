import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
const require=createRequire(join(process.env.ACCEPTANCE_TOOLS_DIR,'package.json'));
const {chromium}=require('playwright-core');
const [mode,directory,installRoot]=process.argv.slice(2);
const endpoint='http://127.0.0.1:19326';
let browser;
let lastConnectionError;
try {
 const deadline=Date.now()+90000;
 while(Date.now()<deadline){
  try {browser=await chromium.connectOverCDP(endpoint,{timeout:2000});break;}catch(error){lastConnectionError=error.message;await new Promise(r=>setTimeout(r,500));}
 }
 assert.ok(browser,'Installed WebView2 exposes the test CDP endpoint: '+lastConnectionError);
 let page;
 while(Date.now()<deadline){
  for(const p of browser.contexts().flatMap(c=>c.pages())){
   if(await p.evaluate(()=>Boolean(window.__TAURI__?.core?.invoke)).catch(()=>false)){page=p;break;}
  }
  if(page)break;
  await new Promise(r=>setTimeout(r,500));
 }
 assert.ok(page,'Installed app initialized real Tauri IPC');
 if(mode==='exit'){
  await page.evaluate(()=>{setTimeout(()=>window.__TAURI__.core.invoke('app_confirmed_exit'),100);});
  console.log('Requested graceful app exit');process.exit(0);
 }
 await page.waitForFunction(()=>document.querySelector('#root')?.innerText.trim().length>20,{},{timeout:60000});
 const data=await page.evaluate(()=>window.__TAURI__.core.invoke('data_dir_status'));
 assert.equal(resolve(data.current).toLowerCase(),resolve(installRoot,'data').toLowerCase());
 assert.equal(data.installLocal,true);
 assert.equal(data.envOverride,null);
 const key='openagent:release-acceptance:persistence';
 if(mode==='seed'){
  await page.evaluate(async({key})=>{
   const value=await window.__TAURI__.core.invoke('settings_load_all');
   value.system.defaultTimeZone='Pacific/Auckland';
   await window.__TAURI__.core.invoke('settings_save_system',{payload:value.system});
   localStorage.setItem(key,'preserve-across-upgrade');
  },{key});
 }
 const state=await page.evaluate(async({key})=>({
  timezone:(await window.__TAURI__.core.invoke('settings_load_all')).system.defaultTimeZone,
  localStorage:localStorage.getItem(key),
  title:document.title,
  textLength:document.querySelector('#root').innerText.trim().length,
 }),{key});
 assert.equal(state.timezone,'Pacific/Auckland');
 assert.equal(state.localStorage,'preserve-across-upgrade');
 const connection=await page.evaluate(()=>window.__TAURI__.core.invoke('kbrain_backend_connection'));
 const health=await fetch(connection.baseUrl+'/v1/health',{headers:{Authorization:'Bearer '+connection.token},signal:AbortSignal.timeout(30000)});
 assert.equal(health.status,200,'Bundled real backend is healthy');
 const backendHealth=await health.json();
 if(mode!=='seed'){
  const lock=JSON.parse(readFileSync(new URL('../release/kbrain.lock.json',import.meta.url),'utf8'));
  assert.equal(backendHealth.build?.version,lock.releaseTag,'Installed backend matches the release lock');
  assert.equal(backendHealth.build?.revision,lock.sourceRevision,'Installed backend matches the locked upstream commit');
 }
 const result={mode,...state,dataRoot:data.current,installLocal:data.installLocal,backendProtocol:connection.protocolVersion,backendBuild:backendHealth.build,backendHealthy:true};
 if(mode!=='seed'){
  const seed=JSON.parse(readFileSync(join(directory,'ui-seed.json'),'utf8'));
  assert.equal(result.backendProtocol,seed.backendProtocol);
 }
 await page.screenshot({path:join(directory,`ui-${mode}.png`),fullPage:true});
 writeFileSync(join(directory,`ui-${mode}.json`),JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify(result));
 process.exit(0);
}catch(error){
 writeFileSync(join(directory,`ui-${mode}-failure.txt`),String(error.stack));
 console.error(error.message);process.exit(1);
}
