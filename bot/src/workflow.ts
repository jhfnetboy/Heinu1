import fs from 'fs';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { CONFIG } from './config';
import { AgentPreferences } from './claude/store';

export class WorkflowBlockedError extends Error {}

export function duplicateFailure(code: number | null, output: string): Error {
  const errcode = output.match(/"?errcode"?\s*:\s*(\d+)/)?.[1]
    ?? output.match(/(?:draft|freepublish):\s*(\d+)/)?.[1];
  if (errcode === '40164' || /invalid ip .*not in whitelist/i.test(output)) {
    const ip = output.match(/invalid ip\s+([\d.]+)/i)?.[1] || '当前公网 IP';
    return new WorkflowBlockedError(`公众号 IP 白名单拒绝（40164）：${ip} 不在白名单。请在公众号后台「设置与开发 → 基本配置 → IP 白名单」添加该 IP，保留已有条目，之后发 /retry all。已暂停自动重试。`);
  }
  if (['40013', '40125', '48001'].includes(errcode || '') || /缺少 WECHAT_APP_ID|无法加载微信客户端|source:.*No such file/i.test(output)) {
    return new WorkflowBlockedError(`公众号查重配置或权限未就绪${errcode ? `（${errcode}）` : ''}；需要修复配置后发 /retry all，已暂停自动重试。`);
  }
  const detail = (output.split('\n').find(line=>/⚠️|❌|error|failed/i.test(line)) || output.trim().split('\n').pop() || `退出码 ${code}`)
    .replace(/((?:access_token|appid|secret)["']?\s*[=:]\s*["']?)[^\s&"',}]+/gi, '$1[redacted]').slice(0,500);
  return new Error(`发布前查重未完成：${detail}；已保留任务，稍后重试`);
}

export type TaskMode = 'publication' | 'research' | 'routine';
export function planTask(prefs:AgentPreferences,mode:TaskMode) {
  const publish=mode==='publication';
  const upgrade=prefs.modelRouting==='auto'&&mode!=='routine';
  return {publish,model:upgrade?CONFIG.RESEARCH_MODEL:prefs.codexModel,
    effort:upgrade?'medium':prefs.reasoningEffort,
    reason:upgrade?publish?'内容三件套自动升档':'复杂任务自动升档':'日常任务'};
}

export async function checkDuplicate(prompt: string, jobId: string, signal?: AbortSignal) {
  const urls = [...prompt.matchAll(/https?:\/\/[^\s，。)）]+/g)].map(m=>m[0]).slice(0,5);
  const entity = prompt.split('\n').find(line=>line.trim())?.slice(0,100) || '微信内容';
  const args = ['-c', 'set -a; source .env; set +a; exec node .agents/skills/blog-publisher/check-duplicate.cjs "$@"',
    'heinu1-dedup', ...urls, entity];
  const result = await new Promise<{code:number|null;output:string}>((resolve,reject)=>{
    const p=spawn('/bin/bash',args,{cwd:CONFIG.BLOG_WORKSPACE,stdio:['ignore','pipe','pipe'],signal});
    let output='';
    p.stdout.on('data',d=>output+=d.toString()); p.stderr.on('data',d=>output+=d.toString());
    p.on('error',reject); p.on('close',code=>resolve({code,output}));
  });
  const dir=path.join(CONFIG.DATA_DIR,'jobs',jobId);fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,'duplicate-check.json');
  fs.writeFileSync(file,JSON.stringify({...result,checkedAt:new Date().toISOString()},null,2),{mode:0o600});
  if (![0,1].includes(result.code ?? -1) || /⚠️\s*公众号账本没查成|source:.*No such file/i.test(result.output)) {
    const state = result.output.match(/```dedup-result\s*([\s\S]*?)```/)?.[1];
    if (state) {
      const data = JSON.parse(state);
      // Owner explicitly requires KB/Blog to proceed while WeChat is blocked.
      // All available local ledgers must actually have been read first.
      if (data.localLedgersRead === true && /40164/.test(data.wechatError || '')) {
        return {file,duplicate:!!data.duplicate,wechatError:duplicateFailure(2,data.wechatError).message};
      }
    }
    throw duplicateFailure(result.code, result.output);
  }
  return {file, duplicate:result.code===1};
}

export function publicationInstruction(jobId: string, check: {file:string;duplicate:boolean;wechatError?:string}, source:string) {
  return `\n\n[机主已授权的默认内容三件套，任务 ${jobId}]
本条消息是内容素材，默认进入 KB、写双语文章、生成与具体内容匹配的 banner、发布 Blog 并创建微信公众号草稿。原始素材已由机器人在写作前入 KB。
机器人已按原始信息源分别安排任务；当前任务的原素材是 ${JSON.stringify(source)}。保留本轮用户的补充要求，发布校验块填写当前素材对应文章的结果，同轮其他独立素材会另行处理。
发布仓库：${CONFIG.BLOG_WORKSPACE}。先读该仓库 AGENTS.md，以及 .agents/skills/blog-publisher/SKILL.md、banner-creator/SKILL.md、seo-geo/SKILL.md，严格按流程执行。
机器人已运行写作前查重，结果在 ${check.file}。${check.duplicate ? '存在旧记录：先核对旧文章、公众号草稿、发布账本和知识库，只补缺失步骤，复用原 slug 和已有 media_id，不另写重复文章。仅有 KB 素材而尚无文章时，继续完成该素材的原始写作流程，不能把已入库误判为已发布。' : '查重未发现旧记录；写作前仍以一手源 URL 和精确实体名补查，确认之后才写。'}
历史失败重试必须先核对现状，只补未完成步骤。先核验线上 Blog、公众号已发布列表、远程草稿箱，再结合本地记录决定复用；不能把本地旧 media_id 当成当前草稿存在的证据。若旧草稿不在远程列表且已发布接口无权限，保留旧记录，wechatStatus 填 recorded、wechatError 说明当前状态未核验，不重新创建可能已经发布的内容。已经成功的部署、草稿、KB 记录不能盲目重建。Banner 必须来自对应文章主题；已有匹配的合格 banner 可复用。
${check.wechatError ? `机主再次明确要求三个渠道分别推进：本地 Blog、M2 发布记录和 KB 已查重，但公众号远程查询被白名单拒绝。错误：${check.wechatError}。这不阻止 KB 和 Blog：先核对本地记录，完成 Blog 部署和线上验证，再对缺失的公众号草稿实际尝试一次 M2。公众号失败也必须输出已验证的 Blog URL；mediaId 留空并填写真实 wechatError，不能中止 Blog、虚构草稿或只回复白名单错误。重试已完成的文章只补公众号。` : ''}
公众号“发布”按既有 skill 创建草稿，不擅自群发。验证 Blog URL、列表、图片和公众号记录；补齐语义索引与发布账本。
完成后向用户汇报三件套，并在末尾另加机器校验块（本块随后会隐藏）：
\`\`\`publication-result
{"slug":"final-english-slug","blogUrl":"https://blog.mushroom.cv/blog/final-english-slug/","mediaId":"当前已核验的草稿 media_id，失败或仅有旧凭证时空字符串","archivedMediaId":"仅 recorded 时填写旧创建凭证的 media_id","wechatStatus":"draft 或 recorded（仅有旧创建凭证而当前状态未核验）","wechatError":"公众号失败或当前状态未核验时填写真实原因"}
\`\`\`
若机主明确写了「找不到/无法核实就放弃」且条件成立，不要写文章：slug、blogUrl、mediaId 留空，wechatStatus 填 skipped，wechatError 写放弃的真实原因。
微信回复第一句必须回答「是不是发布了博客？」并给出是/否和完整链接；分别说明 KB 和公众号草稿状态。若任何一步失败，明确失败，不填写虚假成功结果。`;
}

export interface PublicationProof {slug:string;blogUrl:string;mediaId:string;banner:string;archivedMediaId?:string;wechatStatus?:'draft'|'recorded';wechatError?:string;skipped?:boolean;}

function publicationFiles(root:string,slug:string) {
  const article=`src/content/blog/${slug}.md`;
  if (fs.existsSync(path.join(root,article))) return {
    article,
    read:(file:string)=>fs.readFileSync(path.join(root,file),'utf8'),
    exists:(file:string)=>fs.existsSync(path.join(root,file)),
  };
  // Publishing may leave an approved deployment on an unmerged release branch.
  // Read its committed snapshot without switching or altering the live workspace.
  const git=(args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',timeout:10_000,stdio:['ignore','pipe','pipe']});
  let revision='';
  try {
    const tips=git(['for-each-ref','--sort=-committerdate','--format=%(objectname)','refs/heads','refs/remotes']).trim().split('\n');
    for (const tip of new Set(tips)) {
      if (!/^[a-f0-9]{40,64}$/.test(tip)) continue;
      try {git(['cat-file','-e',`${tip}:${article}`]);revision=tip;break;} catch { /* another branch lacks this article */ }
    }
  } catch { /* not a Git repository */ }
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error(`未找到文章 ${slug}：当前工作区与本地发布分支均无已提交正文；保留任务，不应重复发布`);
  return {article,read:(file:string)=>git(['show',`${revision}:${file}`]),
    exists:(file:string)=>{try {git(['cat-file','-e',`${revision}:${file}`]);return true;}catch{return false;}}};
}

export async function verifyPublication(text: string): Promise<PublicationProof> {
  const match = [...text.matchAll(/```publication-result\s*([\s\S]*?)```/g)].pop();
  if (!match) throw new Error('缺少可核验的三件套发布结果');
  const data = JSON.parse(match[1]);
  // The owner may tell the agent to drop an item it cannot verify ("找不到就放弃").
  // That is a finished outcome, not a failure to retry; the reason must be stated.
  if (data.wechatStatus==='skipped' && !data.slug && !data.mediaId && data.wechatError)
    return {slug:'',blogUrl:'',mediaId:'',banner:'',skipped:true,wechatError:String(data.wechatError)};
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.slug)) throw new Error('发布结果 slug 无效');
  const url=`https://blog.mushroom.cv/blog/${data.slug}/`;
  if (data.blogUrl!==url) throw new Error('Blog URL 与最终 slug 不符');
  const root=CONFIG.BLOG_WORKSPACE;
  const files=publicationFiles(root,data.slug);
  const markdown=files.read(files.article);
  const hero=markdown.match(/^heroImage:\s*["']?([^"'\r\n]+)/m)?.[1]?.trim();
  const banner=hero ? path.posix.normalize(path.posix.join(path.posix.dirname(files.article),hero)) : '';
  if (!hero || !files.exists(banner)) throw new Error('文章 banner 缺失');
  const res=await fetch(url,{signal:AbortSignal.timeout(15_000)});
  if (!res.ok) throw new Error(`Blog 未上线：HTTP ${res.status}`);
  const html=await res.text();
  const og=html.match(/<meta\b[^>]*(?:property|name)=["']og:image["'][^>]*>/i)?.[0] ?? '';
  const stem=path.basename(hero,path.extname(hero));
  if (!og.includes(stem)) throw new Error('线上 Blog 封面与最终文章 banner 不符');
  const receiptId=data.mediaId || (data.wechatStatus==='recorded' ? data.archivedMediaId : '');
  if (receiptId) {
    const record=JSON.parse(files.read(`pipeline/m2/output/${data.slug}.json`));
    if ((record.mediaId ?? record.media_id)!==receiptId) throw new Error('公众号草稿记录未核验');
  } else if (!data.wechatError) throw new Error('公众号草稿缺失且没有失败原因');
  if (data.wechatStatus==='recorded' && (!receiptId || !data.wechatError)) throw new Error('旧公众号凭证必须保留 media_id 和未核验原因');
  return {slug:data.slug,blogUrl:url,mediaId:data.wechatStatus==='recorded' ? '' : data.mediaId || '',banner:hero,
    archivedMediaId:data.wechatStatus==='recorded' ? receiptId : undefined,
    wechatStatus:data.wechatStatus==='recorded' ? 'recorded' : data.mediaId ? 'draft' : undefined,
    wechatError:data.wechatStatus==='recorded' || !data.mediaId ? String(data.wechatError) : ''};
}

export function publicationReply(kbConfirmed:boolean, proof?:{skipped?:boolean;blogUrl?:string;mediaId?:string;archivedMediaId?:string;wechatStatus?:'draft'|'recorded';wechatError?:string}) {
  if (proof?.skipped) return `已按你的条件放弃本篇，未发布博客、未创建公众号草稿。\n原因：${proof.wechatError}\n${kbConfirmed ? '✅ KB：原始素材已入库。' : '❌ KB：尚未确认入库。'}`;
  return (proof?.blogUrl ? `是不是发布了博客？是，已核验上线。\n✅ Blog：${proof.blogUrl}` : '是不是发布了博客？尚未核验发布成功。\n❌ Blog：尚无可核验的上线链接。')
    + `\n${kbConfirmed ? '✅ KB：原始素材已入库。' : '❌ KB：尚未确认入库。'}`
    + (proof?.wechatStatus==='recorded' ? `\nℹ️ 公众号：保留旧创建凭证（media_id: ${proof.archivedMediaId || proof.mediaId}）；${proof.wechatError}。未重新创建。`
      : proof?.mediaId ? `\n✅ 公众号草稿：已创建（media_id: ${proof.mediaId}）` : `\n❌ 公众号草稿：未确认创建${proof?.wechatError ? `；${proof.wechatError}` : '。'}`);
}

export function stripPublication(text:string) {
  return text.replace(/```publication-result[\s\S]*?(?:```|$)/g,'').trim();
}
