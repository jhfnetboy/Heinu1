// Real model replay only: no iLink, KB writes, article creation or publication.
import assert from 'node:assert/strict';
import {classifyIntent,IntentContext} from '../src/intent';
import type {WorkflowJob} from '../src/claude/store';

const prefs={provider:'codex',codexModel:'gpt-6-luna',reasoningEffort:'medium',modelRouting:'auto'} as const;
const original:WorkflowJob={id:'aura-job',user_openid:'test',workspace:'blog',prompt:'来源：arXiv · AURA流式数字人',context_json:'{}',
  status:'failed',attempts:3,error:'文章在发布分支，当前分支找不到正文',next_retry:0,created_at:1,session_uuid:'',provider:'codex',kb_confirmed:1,result_json:'',instruction:''};
const message=(id:string,text:string)=>({id,text,hasMedia:false,jobId:'',receivedAt:id==='source'?1:2});
const context=(text:string,followup=false,jobs:WorkflowJob[]=[]):IntentContext=>({workspace:'blog',busy:false,currentIds:[followup?'current':'source'],
  messages:followup?[message('source','来源：arXiv · GEOHunter（11月19日）'),message('current',text)]:[message('source',text)],
  replies:followup?[{text:'GEOHunter 双语稿和入库已完成，尚未发布。',created_at:1}]:[],jobs});
async function check(text:string,ctx:IntentContext,allowed:string[],targetIds:string[]=[]) {
  const decision=await classifyIntent(text,ctx,prefs,AbortSignal.timeout(60000));
  assert(allowed.includes(decision.action),JSON.stringify({text,decision,allowed}));
  if(targetIds.length){assert.equal(decision.action,'publication');if(decision.action==='publication')assert.deepEqual(decision.targets.map(t=>t.id).sort(),targetIds.sort());}
  console.log(JSON.stringify({message:text,decision}));
  return decision;
}
async function main(){
  await check('来源：arXiv · GEOHunter（11月19日）',context('来源：arXiv · GEOHunter（11月19日）'),['publication'],['source']);
  for(const text of ['执行写文章，默认三件套','三件套就是入库，写文章发公众号，发blog,记住这个，然后执行一次'])
    await check(text,context(text,true),['publication'],['source']);
  const both='把这个去掉，每次自己判断，执行三件套，包括上次和我下面这个:\nhttps://huggingface.co/inclusionAI/SingVL_S1_4B';
  await check(both,context(both,true),['publication'],['source','current']);
  await check('重试一下',context('重试一下',false,[original]),['retry']);
  const complete={...original,status:'complete',error:'',result_json:JSON.stringify({slug:'aura',blogUrl:'https://blog.mushroom.cv/blog/aura/',mediaId:'verified-draft'})};
  await check('把刚才AURA那篇的结论更新一下，然后同步博客和公众号',context('把刚才AURA那篇的结论更新一下，然后同步博客和公众号',false,[complete]),['publication'],['aura-job']);
  await check('AURA现在到底发布了没有？',context('AURA现在到底发布了没有？',false,[complete]),['reply']);
  const correction=await check('我没说不部署，你是不是自己加了限制？',context('我没说不部署，你是不是自己加了限制？',true),['reply','task','publication']);
  if(correction.action==='publication')assert.deepEqual(correction.targets,[{kind:'message',id:'source'}]);
  const fresh='这个库讲任务重试：https://github.com/example/retry-tool，介绍一下';
  await check(fresh,context(fresh,false,[original]),['publication'],['source']);
  const debug='这是报错的后台链接 https://example.com/account，帮我检查，不要写文章';
  await check(debug,context(debug),['task']);
  const preference='以后给你信息源默认三件套，沟通时你自己理解，不要生硬匹配';
  await check(preference,context(preference),['reply','task']);
}
main().catch(err=>{console.error(err.message);process.exitCode=1;});
