import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
const execAsync = promisify(exec);
export const toolSchemas = [
  {type:'function',function:{name:'read_file',description:'Read a text file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}},
  {type:'function',function:{name:'write_file',description:'Write a whole file (creates dirs)',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content']}}},
  {type:'function',function:{name:'edit_file',description:'Replace exact old_text with new_text once',parameters:{type:'object',properties:{path:{type:'string'},old_text:{type:'string'},new_text:{type:'string'}},required:['path','old_text','new_text']}}},
  {type:'function',function:{name:'list_files',description:'List files recursively (skips .git/node_modules)',parameters:{type:'object',properties:{dir:{type:'string'}}}}},
  {type:'function',function:{name:'grep',description:'Search text with ripgrep if available, else grep -rn',parameters:{type:'object',properties:{pattern:{type:'string'},dir:{type:'string'}},required:['pattern']}}},
  {type:'function',function:{name:'bash',description:'Run a shell command in the workspace',parameters:{type:'object',properties:{command:{type:'string'}},required:['command']}}},
];
export const MUTATING = new Set(['write_file','edit_file','bash']);
const safe = (root,p)=>{const r=path.resolve(root,p||'.'); if(r!==root && !r.startsWith(root+path.sep)) throw new Error('path escapes workspace: '+p); return r;};
export function diffPreview(oldText,newText,file){
  const a=oldText.split('\n'), b=newText.split('\n'); const out=[`--- a/${file}`,`+++ b/${file}`];
  const setA=new Set(a), setB=new Set(b);
  for(const l of a) if(!setB.has(l)) out.push('-'+l);
  for(const l of b) if(!setA.has(l)) out.push('+'+l);
  return out.slice(0,80).join('\n');
}
export async function runTool(name,args,root){
  try{
    if(name==='read_file') return (await fs.readFile(safe(root,args.path),'utf8')).slice(0,30000);
    if(name==='write_file'){const p=safe(root,args.path); await fs.mkdir(path.dirname(p),{recursive:true}); await fs.writeFile(p,args.content); return `wrote ${args.path} (${args.content.length} bytes)`;}
    if(name==='edit_file'){const p=safe(root,args.path); const cur=await fs.readFile(p,'utf8'); if(!cur.includes(args.old_text)) return 'ERROR: old_text not found'; await fs.writeFile(p,cur.replace(args.old_text,args.new_text)); return `edited ${args.path}`;}
    if(name==='list_files'){const out=[]; async function walk(d,depth){ if(depth>6||out.length>500)return; for(const e of await fs.readdir(d,{withFileTypes:true})){ if(['.git','node_modules'].includes(e.name))continue; const p=path.join(d,e.name); if(e.isDirectory())await walk(p,depth+1); else out.push(path.relative(root,p)); }} await walk(safe(root,args.dir||'.'),0); return out.join('\n')||'(empty)';}
    if(name==='grep'){const dir=safe(root,args.dir||'.'); const cmd=`(command -v rg >/dev/null && rg -n --max-count 5 ${JSON.stringify(args.pattern)} ${JSON.stringify(dir)} || grep -rn ${JSON.stringify(args.pattern)} ${JSON.stringify(dir)}) | head -100`; const {stdout}=await execAsync(cmd,{timeout:30000}); return stdout||'(no matches)';}
    if(name==='bash'){const {stdout,stderr}=await execAsync(args.command,{cwd:root,timeout:120000,maxBuffer:1024*1024}); return (stdout+stderr).slice(0,20000)||'(no output)';}
    return 'ERROR: unknown tool '+name;
  }catch(e){ return 'ERROR: '+(e.stdout||'')+(e.stderr||'')+e.message; }
}
