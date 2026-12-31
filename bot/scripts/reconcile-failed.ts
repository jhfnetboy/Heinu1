import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {CONFIG} from '../src/config';
import {verifyPublication} from '../src/workflow';

// Read-only by default. --apply only repairs jobs with independently verified receipts.
const out=path.join(CONFIG.DATA_DIR,'maintenance','20261121-failed');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const save=(name:string,data:unknown)=>fs.writeFileSync(path.join(out,name),JSON.stringify(data,null,2),{mode:0o600});
const db=new Database(CONFIG.DB_FILE,{readonly:true});
const jobs=db.prepare("SELECT * FROM workflow_jobs WHERE status IN ('failed','blocked') ORDER BY created_at").all() as Array<{id:string;user_openid:string;prompt:string;context_json:string;result_json:string;kb_confirmed:number}>;
db.close();
if(!jobs.length){console.log('No failed jobs; existing reconciliation evidence is unchanged.');process.exit(0);}
if(!fs.existsSync(path.join(out,'jobs-before.json')))save('jobs-before.json',jobs);
const entries=new Map<string,{slug:string;mediaId:string;jobs:string[]}>();
for(const job of jobs) {
  const sources=[JSON.parse(job.result_json||'{}')];
  for(const name of ['publication-results.json','publication-result.json']) {
    const file=path.join(CONFIG.DATA_DIR,'jobs',job.id,name);
    if(fs.existsSync(file)) {const d=JSON.parse(fs.readFileSync(file,'utf8'));sources.push(...(Array.isArray(d)?d:[d]));}
  }
  for(const source of sources) {
    if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.slug||''))continue;
    const e=entries.get(source.slug)||{slug:source.slug,mediaId:'',jobs:[]};
    if(!e.jobs.includes(job.id))e.jobs.push(job.id);
    if(source.mediaId||source.archivedMediaId)e.mediaId=source.mediaId||source.archivedMediaId;
    entries.set(e.slug,e);
  }
}
const env=Object.fromEntries(fs.readFileSync(path.join(CONFIG.BLOG_WORKSPACE,'.env'),'utf8').split('\n').flatMap(line=>{
  const m=line.match(/^(\w+)=(.*)$/);return m?[[m[1],m[2].trim().replace(/^["']|["']$/g,'')]]:[];
}));
async function main() {
  const tokenData=await (await fetch(`https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(env.WECHAT_APP_ID)}&secret=${encodeURIComponent(env.WECHAT_APP_SECRET)}`,{signal:AbortSignal.timeout(30000)})).json();
  if(!tokenData.access_token)throw new Error('WeChat token error '+tokenData.errcode);
  const api=async(endpoint:string,body:unknown)=>(await fetch(`https://api.weixin.qq.com/cgi-bin/${endpoint}?access_token=${tokenData.access_token}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)})).json();
  const remote:{drafts:any[];published:any[];publishedError:string}={drafts:[],published:[],publishedError:''};
  for(const ep of ['draft','freepublish']) {
    for(let offset=0;;offset+=20) {
      const data=await api(ep+'/batchget',{offset,count:20,no_content:0});
      if(data.errcode){if(ep==='draft')throw new Error('WeChat draft ledger error '+data.errcode);remote.publishedError='freepublish '+data.errcode;break;}
      const items=data.item||[];remote[ep==='draft'?'drafts':'published'].push(...items);if(items.length<20)break;
    }
  }
  save('remote-ledgers.json',remote);
  const results=[];
  for(const e of entries.values()) {
    const url=`https://blog.mushroom.cv/blog/${e.slug}/`;
    const file=path.join(CONFIG.BLOG_WORKSPACE,'pipeline/m2/output',e.slug+'.json');
    const record=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):undefined;
    const previousId=record?.mediaId||record?.media_id||e.mediaId;
    const matches=remote.drafts.flatMap(item=>(item.content?.news_item||[]).map((article:any)=>({mediaId:item.media_id,article})))
      .filter(x=>x.article.content_source_url===url);
    if(matches.length>1)throw new Error('Multiple drafts need review: '+e.slug);
    const current=matches[0];
    let proof;
    if(current) {
      if(!record||current.mediaId!==previousId||current.article.title!==record.title||current.article.digest!==record.digest||current.article.author!==record.author||!current.article.thumb_media_id)throw new Error('Current draft receipt mismatch: '+e.slug);
      const local=fs.readFileSync(path.join(CONFIG.BLOG_WORKSPACE,'pipeline/m2/output',e.slug+'.html'),'utf8');
      const compare=JSON.parse(execFileSync('python3',[path.join(CONFIG.BLOG_WORKSPACE,'source/20261112-rayline-arc/wechat-content-canonical.py')],{input:JSON.stringify({local,remote:current.article.content}),encoding:'utf8'}));
      if(!compare.fullTextMatches||!compare.imageIdentitiesMatch)throw new Error('Current draft content mismatch: '+e.slug);
      proof={slug:e.slug,blogUrl:url,mediaId:current.mediaId,wechatStatus:'draft',wechatError:''};
      save(e.slug+'-content-verification.json',compare);
    } else if(previousId) {
      const old=await api('draft/get',{media_id:previousId});
      if(!old.errcode)throw new Error('Draft exists outside ledger match: '+e.slug);
      if(![40007,46002].includes(old.errcode))throw new Error('Cannot establish draft status: '+old.errcode);
      proof={slug:e.slug,blogUrl:url,mediaId:'',archivedMediaId:previousId,wechatStatus:'recorded',wechatError:`当前草稿箱无匹配项，旧ID返回${old.errcode}；${remote.publishedError||'已发布列表无匹配项'}。保留旧创建凭证，当前发布状态未核验，不重复创建。`};
    } else {results.push({...e,unresolved:'No previous draft receipt'});continue;}
    const verified=await verifyPublication('```publication-result\n'+JSON.stringify(proof)+'\n```');
    results.push({...e,proof:verified,checkedAt:new Date().toISOString()});
    console.log(JSON.stringify({slug:e.slug,status:verified.wechatStatus,blogVerified:true}));
  }
  save('verified-articles.json',results);
  save('unmapped-jobs.json',jobs.filter(j=>!results.some(r=>r.jobs.includes(j.id))));
  if(process.argv.includes('--apply')) {
    const kb=JSON.parse(fs.readFileSync(path.join(out,'kb-verification.json'),'utf8'));
    const writer=new Database(CONFIG.DB_FILE);
    await writer.backup(path.join(out,'sessions-before-reconcile.db'));
    writer.transaction(()=>{
      for(const job of jobs) {
        const articles=results.filter(r=>r.jobs.includes(job.id));
        if(!articles.length||articles.some(a=>!('proof' in a))||!kb.jobs[job.id]?.verified)continue;
        const primary=articles.find(a=>a.slug===JSON.parse(job.result_json||'{}').slug)||articles[0];
        if(!('proof' in primary))continue;
        const proof={...primary.proof,articles:articles.map(a=>'proof' in a?a.proof:null),reconciledAt:new Date().toISOString()};
        writer.prepare("UPDATE workflow_jobs SET status='complete',error='',next_retry=0,result_json=? WHERE id=? AND status IN ('failed','blocked')").run(JSON.stringify(proof),job.id);
        const dir=path.join(CONFIG.DATA_DIR,'jobs',job.id);
        fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'reconciliation-20261121.json'),JSON.stringify(proof,null,2),{mode:0o600});
      }
    })();
    console.log('Remaining failed jobs:',writer.prepare("SELECT count(*) n FROM workflow_jobs WHERE status IN ('failed','blocked')").get());writer.close();
  }
}
main().catch(err=>{console.error(String(err.message).replace(/access_token=[^&\s]+/g,'access_token=[redacted]'));process.exitCode=1;});
