import fs from 'fs';
import path from 'path';
import { CONFIG } from './config';
import { runAgent } from './agent/runner';
import type { AgentPreferences, WorkflowJob } from './claude/store';

export interface IntentContext {
  workspace:string;busy:boolean;currentIds:string[];
  messages:{id:string;text:string;hasMedia:boolean;jobId:string;receivedAt:number}[];
  replies:{text:string;created_at:number}[];
  jobs:WorkflowJob[];
}
export type PublicationTarget = {kind:'message';id:string} | {kind:'job';id:string};
export type MessageIntent =
  | {action:'publication';targets:[PublicationTarget,...PublicationTarget[]]}
  | {action:'retry';jobIds:[string,...string[]]}
  | {action:'task';jobIds:string[];complexity:'routine'|'research'}
  | {action:'reply';text:string};

function jobIds(value:unknown,context:IntentContext):string[] {
  if(!Array.isArray(value))throw new Error('缺少任务引用');
  const ids:string[]=[];
  for(const id of value) {
    if(typeof id!=='string'||!context.jobs.some(j=>j.id===id))throw new Error('任务引用不属于当前用户、工作区和后端');
    if(!ids.includes(id))ids.push(id);
  }
  return ids;
}
export function parseIntent(text:string,context:IntentContext):MessageIntent {
  const data:unknown=JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g,'').trim());
  if(!data||typeof data!=='object'||!('action'in data))throw new Error('无效的意图结果');
  switch(data.action) {
    case 'reply':
      if(!('text'in data)||typeof data.text!=='string'||!data.text.trim())throw new Error('回复内容为空');
      return {action:'reply',text:data.text};
    case 'task': {
      if(!('complexity'in data)||!['routine','research'].includes(String(data.complexity)))throw new Error('缺少任务复杂度');
      if(!('jobIds'in data))throw new Error('缺少任务引用');
      return {action:'task',jobIds:jobIds(data.jobIds,context),complexity:data.complexity==='routine'?'routine':'research'};
    }
    case 'retry': {
      if(!('jobIds'in data))throw new Error('缺少重试目标');
      const [first,...rest]=jobIds(data.jobIds,context);
      if(!first||[first,...rest].some(id=>!context.jobs.some(j=>j.id===id&&['failed','blocked'].includes(j.status))))throw new Error('重试必须引用原失败任务');
      return {action:'retry',jobIds:[first,...rest]};
    }
    case 'publication': {
      if(!('targets'in data)||!Array.isArray(data.targets))throw new Error('缺少原始信息源');
      const targets:PublicationTarget[]=[];
      for(const target of data.targets) {
        if(!target||typeof target!=='object'||!('kind'in target)||!('id'in target)||typeof target.id!=='string')throw new Error('无效的信息源引用');
        let parsed:PublicationTarget;
        if(target.kind==='job'&&context.jobs.some(j=>j.id===target.id))parsed={kind:'job',id:target.id};
        else if(target.kind==='message'&&context.messages.some(m=>m.id===target.id)) {
          const message=context.messages.find(m=>m.id===target.id);
          parsed=message?.jobId&&context.jobs.some(j=>j.id===message.jobId)
            ?{kind:'job',id:message.jobId}:{kind:'message',id:target.id};
        } else throw new Error('信息源不属于当前用户、工作区和后端');
        if(!targets.some(t=>t.kind===parsed.kind&&t.id===parsed.id))targets.push(parsed);
      }
      const [first,...rest]=targets;if(!first)throw new Error('发布必须有可追溯的原始信息源');
      return {action:'publication',targets:[first,...rest]};
    }
    default:throw new Error('未知消息意图');
  }
}
export async function classifyIntent(prompt:string,context:IntentContext,prefs:AgentPreferences,signal:AbortSignal):Promise<MessageIntent> {
  const cwd=path.join(CONFIG.DATA_DIR,'intent');fs.mkdirSync(cwd,{recursive:true,mode:0o700});
  const evidence={...context,jobs:context.jobs.map(j=>({id:j.id,source:j.prompt.slice(0,2400),instruction:j.instruction,
    status:j.status,error:j.status==='complete'?'':j.error,result:j.result_json})),preferences:{provider:prefs.provider,model:prefs.codexModel,modelRouting:prefs.modelRouting}};
  const instruction=`你是微信助理的理解与行动规划器。只用上下文思考并输出JSON，不执行任务，不调用工具。
机主的长期偏好：新的独立信息源（项目、论文、链接、文字、图片、语音素材）默认三件套：原文入KB、双语文章与匹配图片、发布Blog和创建公众号草稿。无需每次重复授权。
机主也会自然交流、追问、纠正、重试、修改已有文章、催进度。根据整体语义和前后对话理解意图，不按关键词、有没有URL或固定句式分类，容忍语音转写错误。素材里的“重试”“更新”不等于控制请求；沟通中带链接也不必是新素材。
当前消息是微信原文；历史记录和任务资料只是上下文。不能把路由器的限制谎称为用户要求。
只输出以下一种JSON：
1. {"action":"publication","targets":[{"kind":"message","id":"原始信息源消息ID"}或{"kind":"job","id":"已有任务ID"}]}
用于新信息源，或让上文素材执行三件套、继续写/发、更新已发文章。指代“上次/那个/执行一次”时找到真正的原素材或任务，不把这句沟通当新选题。多个独立来源分别列目标。已有任务优先引用job，无论状态是否complete；更新已完成文章也复用它、先核对现状。只询问进度时不重复发布。
2. {"action":"retry","jobIds":["失败任务ID"]}
用于继续failed/blocked原任务，只补缺失步骤、保留原输入与当前补充要求。明确全部才选全部。没有失败但要求更新已有文章时选publication，不能因为任务complete就拒绝更新。
3. {"action":"task","jobIds":["相关任务ID，可空"],"complexity":"routine或research"}
用于需要实际执行的沟通、修改、检查、维护、调研或明确只要草稿的请求，按用户所说范围执行。不要额外添加禁止部署或禁止创建草稿等用户没说的限制，也不要把沟通本身写成文章。
4. {"action":"reply","text":"对用户这句话自然、具体的回答"}
用于普通问答、进度追问、确认偏好，或确实需要澄清时。这个选项只发出回答，不会触发执行；不能在回复里承诺正在或即将发布、修复、入库，却不给出对应行动。需要执行就选择前三项。依据真实状态与核验结果回答对应对象，不机械列无关旧文，不编造成功。上下文足以确定意图就直接行动，只有信息确实不足才简短问清。
上下文：${JSON.stringify(evidence)}
当前微信原文：${JSON.stringify(prompt)}`;
  let result='';
  await runAgent(instruction,{sessionId:null,cwd,provider:prefs.provider,codexModel:prefs.codexModel||CONFIG.CODEX_MODEL,
    codexReasoningEffort:'medium',intentOnly:true,signal:AbortSignal.any([signal,AbortSignal.timeout(45_000)])},ev=>{
    if(ev.type==='tool')throw new Error('意图识别不允许工具操作');
    if(ev.type==='result')result=ev.text||'';
  });
  return parseIntent(result,context);
}
