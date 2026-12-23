#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin, stdout, argv, env, cwd, exit } from 'node:process';
import { execSync } from 'node:child_process';
import { MockClient, OpenAIClient, runAgent } from '../src/agent.js';
import * as ui from '../src/ui.js';

const args=argv.slice(2);
const yes=args.includes('--yes')||args.includes('-y');
const mock=args.includes('--mock');
const prompt=args.filter(a=>!a.startsWith('-')).join(' ');
const root=cwd();
const rl=readline.createInterface({input:stdin,output:stdout});
async function confirm(name,a){
  if(yes) return true;
  const ans=await rl.question(`Allow ${name}? [y/N/always] `);
  if(ans.trim().toLowerCase()==='always'){ process.env.MOCHIBUFF_YES='1'; return true; }
  return /^y(es)?$/i.test(ans.trim());
}
const confirmFn=async(n,a)=> (yes||env.MOCHIBUFF_YES) ? true : confirm(n,a);
function makeClient(){
  if(mock) return new MockClient();
  const apiKey=env.MOCHIBUFF_API_KEY||env.OPENAI_API_KEY;
  const baseUrl=env.MOCHIBUFF_BASE_URL||'https://api.openai.com/v1';
  const model=env.MOCHIBUFF_MODEL||'gpt-4o-mini';
  if(!apiKey){ console.error('No API key. Set MOCHIBUFF_API_KEY (any OpenAI-compatible provider), or run with --mock.'); exit(2); }
  return new OpenAIClient({baseUrl,apiKey,model});
}
ui.banner({model:mock?'mock':(env.MOCHIBUFF_MODEL||'gpt-4o-mini'),cwd:root});
let history=[];
async function handle(line){
  line=line.trim(); if(!line) return true;
  if(line==='/exit'||line==='/quit') return false;
  if(line==='/help'){ console.log('/help /model /clear /diff /init /exit\nAnything else is sent to the agent. Mutating tools ask permission (diff shown first); --yes skips.'); return true; }
  if(line==='/model'){ console.log(mock?'mock':`${env.MOCHIBUFF_MODEL||'gpt-4o-mini'} @ ${env.MOCHIBUFF_BASE_URL||'https://api.openai.com/v1'}`); return true; }
  if(line==='/clear'){ history=[]; console.log('cleared'); return true; }
  if(line==='/diff'){ try{console.log(execSync('git diff',{cwd:root}).toString()||'(no diff)')}catch(e){console.log('git diff failed')} return true; }
  if(line==='/init') line='Inspect this repo and write a concise MOCHIBUFF.md describing structure, build and test commands.';
  ui.userEcho(line); let steps=0; const spin=new ui.Spinner(); spin.start();
  const log=e=>{ spin.stop(); if(e.type==='tool'){steps++;ui.toolLine(e.name,e.args);} else if(e.type==='diff')ui.diffBlock(e.text); else if(e.type==='result')ui.toolResult(e.text); else if(e.type==='answer')console.log(e.text); };
  let messages; try{ ({messages}=await runAgent({client:makeClient(),root,prompt:line,history,confirm:confirmFn,log})); } finally { spin.stop(); }
  ui.statusBar({model:mock?'mock':(env.MOCHIBUFF_MODEL||'gpt-4o-mini'),steps});
  history=messages.slice(1).slice(-40);
  return true;
}
try{
  if(prompt){ await handle(prompt); }
  else { stdout.write('\n> '); for await (const line of rl){ if(!(await handle(line))) break; stdout.write('\n> '); } }
}catch(e){ console.error('error:',e.message); exitCode(1); }
rl.close();
function exitCode(c){ process.exitCode=c; }
