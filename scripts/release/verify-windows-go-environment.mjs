import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync,readFileSync,openSync,closeSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {readLock} from './prepare-kbrain.mjs';
import {backendStabilityEnvironment} from './test-kbrain-backend-stability.mjs';
if(process.env.GITHUB_ACTIONS!=='true'||process.platform!=='win32')throw new Error('Use an ephemeral Windows Actions runner');
const evidence=join(process.env.RUNNER_TEMP,'go-environment-evidence');mkdirSync(evidence,{recursive:true});
const source=join(process.env.RUNNER_TEMP,'go-source'),state=join(process.env.RUNNER_TEMP,'go-state'),home=join(state,'home');mkdirSync(home,{recursive:true});
const lock=await readLock();
function git(args,cwd){const result=spawnSync('git',args,{cwd,encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);return result.stdout;}
git(['clone','--no-checkout','--',lock.repository,source]);
git(['-c','core.autocrlf=false','checkout','--detach',lock.sourceRevision],source);
for(const patch of lock.patches){const path=resolve('patches/kbrain',patch.file);if(createHash('sha256').update(readFileSync(path)).digest('hex')!==patch.sha256)throw new Error('Patch hash mismatch: '+patch.file);git(['apply','--check',path],source);git(['apply',path],source);}
const env={...backendStabilityEnvironment(process.env,state,home),CGO_ENABLED:'0',TERM:'xterm-256color'};delete env.NO_COLOR;
const tests='^(TestPluginPanelErrorsAreReported|TestPluginPanelAssetsServeSandboxed|TestWorkspacePluginPanelsFollowTrust|TestTrustRoutesRoundTripAndGateProjectPrompts|TestWindows.*|TestSandboxedChildDoesNotInheritCredentials|TestSandboxedShellCommands)$';
const args=['test','-json','-p','1','./internal/backend','./internal/sandbox','./internal/tools','./internal/tools/bashrun','-run',tests,'-count=1','-timeout=10m'];
const fd=openSync(join(evidence,'tests.log'),'w');const startedAt=new Date().toISOString();const result=spawnSync('go',args,{cwd:source,env,stdio:['ignore',fd,fd]});closeSync(fd);
const summary={sourceRevision:lock.sourceRevision,patches:lock.patches,args,startedAt,endedAt:new Date().toISOString(),exitCode:result.status,error:result.error?.message,goVersion:spawnSync('go',['version'],{encoding:'utf8'}).stdout.trim()};writeFileSync(join(evidence,'summary.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify({exitCode:result.status,startedAt,endedAt:summary.endedAt}));process.exitCode=result.status??1;
