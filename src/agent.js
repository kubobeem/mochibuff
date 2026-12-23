import { toolSchemas, runTool, MUTATING, diffPreview } from './tools.js';
import fs from 'node:fs/promises';
import path from 'node:path';

export const SYSTEM = `You are mochibuff, a terminal coding agent in the style of Claude Code.
Work in small steps: inspect before editing, edit minimally, run tests after changes.
Use tools instead of guessing file contents. Keep final answers short and concrete.
Never invent test results; report only what tools returned.`;

export class MockClient {
  constructor(){ this.step=0; }
  async chat(messages){
    this.step++;
    if(this.step===1) return {choices:[{message:{role:'assistant',content:'',tool_calls:[{id:'call_1',type:'function',function:{name:'list_files',arguments:'{}'}}]}}]};
    const files = messages.at(-1)?.content || '';
    return {choices:[{message:{role:'assistant',content:`Mock run OK. I listed the workspace via the list_files tool and got:\n${files.split('\n').slice(0,10).join('\n')}\nSet MOCHIBUFF_API_KEY + MOCHIBUFF_BASE_URL + MOCHIBUFF_MODEL for a real model.`}}]};
  }
}
export class OpenAIClient {
  constructor({baseUrl,apiKey,model}){ Object.assign(this,{baseUrl:baseUrl.replace(/\/$/,''),apiKey,model}); }
  async chat(messages){
    const res = await fetch(this.baseUrl+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${this.apiKey}`},body:JSON.stringify({model:this.model,messages,tools:toolSchemas,tool_choice:'auto'})});
    if(!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0,500)}`);
    return res.json();
  }
}
export async function runAgent({client,root,prompt,history=[],confirm=async()=>true,log=console.log,maxSteps=25}){
  const messages=[{role:'system',content:SYSTEM},...history,{role:'user',content:prompt}];
  for(let i=0;i<maxSteps;i++){
    const data=await client.chat(messages);
    const msg=data.choices?.[0]?.message;
    if(!msg) throw new Error('empty API response');
    messages.push(msg);
    if(!msg.tool_calls?.length){ if(msg.content) log({type:'answer',text:msg.content}); return {messages,answer:msg.content||''}; }
    for(const call of msg.tool_calls){
      const name=call.function.name; let args={}; try{args=JSON.parse(call.function.arguments||'{}')}catch{}
      log({type:'tool',name,args});
      if(MUTATING.has(name)){
        if(name==='write_file'||name==='edit_file'){
          let old=''; try{old=await fs.readFile(path.resolve(root,args.path),'utf8')}catch{}
          const neu=name==='write_file'?args.content:old.replace(args.old_text||'',args.new_text||'');
          log({type:'diff',text:diffPreview(old,neu,args.path)});
        }
        if(!(await confirm(name,args))){ messages.push({role:'tool',tool_call_id:call.id,content:'User denied this tool call.'}); continue; }
      }
      const result=await runTool(name,args,root);
      log({type:'result',text:String(result)});
      messages.push({role:'tool',tool_call_id:call.id,content:String(result)});
    }
  }
  throw new Error('max steps reached');
}
