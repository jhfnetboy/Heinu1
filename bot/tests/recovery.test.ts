import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {CONFIG} from '../src/config';
import {verifyPublication} from '../src/workflow';
import {parseIntent,classifyIntent} from '../src/intent';
import {SessionStore} from '../src/claude/store';
import {Router} from '../src/router';
import {WorkspaceManager} from '../src/workspace';
import type {Sender} from '../src/ilink/sender';

test('verifies an already deployed release after the publishing CLI switches back to main',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'heinu1-release-'));
  const oldRoot=CONFIG.BLOG_WORKSPACE,oldFetch=globalThis.fetch;
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,stdio:'pipe',encoding:'utf8'});
  try {
    git('init','-b','main');git('config','user.name','Test');git('config','user.email','test@example.invalid');
    git('commit','--allow-empty','-m','base');git('switch','-c','publish/aura');
    for(const folder of ['src/content/blog','src/assets/images','pipeline/m2/output'])fs.mkdirSync(path.join(root,folder),{recursive:true});
    fs.writeFileSync(path.join(root,'src/content/blog/aura-test.md'),'---\nheroImage: "../../assets/images/aura-banner.jpg"\n---\nbody');
    fs.writeFileSync(path.join(root,'src/assets/images/aura-banner.jpg'),'image');
    git('add','.');git('commit','-m','publish article');
    fs.writeFileSync(path.join(root,'pipeline/m2/output/aura-test.json'),JSON.stringify({mediaId:'verified-draft'}));
    git('add','.');git('commit','-m','persist draft receipt');git('switch','main');
    CONFIG.BLOG_WORKSPACE=root;
    globalThis.fetch=async()=>new Response('<meta property="og:image" content="https://site/aura-banner.hash.webp">',{status:200});
    const result=(mediaId='verified-draft',slug='aura-test')=>'```publication-result\n'+JSON.stringify({slug,blogUrl:`https://blog.mushroom.cv/blog/${slug}/`,mediaId})+'\n```';
    const proof=await verifyPublication(result());
    assert.equal(proof.mediaId,'verified-draft');assert.match(proof.blogUrl,/aura-test/);
    assert.equal(git('branch','--show-current').trim(),'main');
    assert.equal(fs.existsSync(path.join(root,'src/content/blog/aura-test.md')),false);
    await assert.rejects(verifyPublication(result('forged')),/公众号草稿记录未核验/);
    await assert.rejects(verifyPublication(result('verified-draft','missing-topic')),/未找到文章/);
    globalThis.fetch=async()=>new Response('missing',{status:404});
    await assert.rejects(verifyPublication(result()),/HTTP 404/);
  } finally {CONFIG.BLOG_WORKSPACE=oldRoot;globalThis.fetch=oldFetch;fs.rmSync(root,{recursive:true,force:true});}
});

function harness(resolve:typeof classifyIntent) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'heinu1-context-')),oldWs=CONFIG.WORKSPACES_FILE;
  CONFIG.WORKSPACES_FILE=path.join(root,'workspaces.json');
  fs.writeFileSync(CONFIG.WORKSPACES_FILE,JSON.stringify({default:'blog',workspaces:{blog:{path:root,description:'test'}}}));
  const store=new SessionStore(path.join(root,'sessions.db'),'codex'),replies:string[]=[],calls:unknown[][]=[];
  const sender={send:async(_u:string,_c:string,text:string)=>{replies.push(text);},sendTyping:async()=>{}} as unknown as Sender;
  const router=new Router(sender,store,new WorkspaceManager(),undefined,resolve);
  (router as any).runTask=async(...args:unknown[])=>{calls.push(args);};
  let sequence=1;
  return {store,router,replies,calls,
    send:async(text:string,voice=false)=>{
      await router.handle({message_id:sequence++,from_user_id:'owner',context_token:'context',item_list:[voice?{type:3,voice_item:{text}}:{type:1,text_item:{text}}]});
      await (router as any).flushTurn('owner');
    },
    close:()=>{CONFIG.WORKSPACES_FILE=oldWs;store.close();fs.rmSync(root,{recursive:true,force:true});}};
}

test('follow-up publication refers to the previous source even when it never became a workflow job',async()=>{
  const h=harness(async(prompt,context)=>{
    assert.equal(prompt,'执行写文章，默认三件套');
    assert(context.messages.some(m=>m.id==='geohunter-source'&&m.text==='来源：arXiv · GEOHunter（11月19日）'));
    assert(context.replies.some(r=>r.text==='GEOHunter 双语稿已完成。'));
    return parseIntent('{"action":"publication","targets":[{"kind":"message","id":"geohunter-source"}]}',context);
  });
  h.store.receive('geohunter-source','owner','blog',[{type:1,text_item:{text:'来源：arXiv · GEOHunter（11月19日）'}}]);
  h.store.attachInbox(['geohunter-source'],'');h.store.rememberReply('owner','blog','codex','GEOHunter 双语稿已完成。');
  try {
    await h.send('执行写文章，默认三件套');
    assert.equal(h.calls.length,1);assert.equal(h.calls[0][1],'来源：arXiv · GEOHunter（11月19日）');
    assert.equal(h.calls[0][5],'publication');assert.equal(h.calls[0][6],'执行写文章，默认三件套');
    assert.deepEqual(h.calls[0][4],['geohunter-source']);
  }finally{h.close();}
});

test('updating a completed article reuses its job and persists the new instruction without discarding proof',async()=>{
  const h=harness(async(_prompt,context)=>parseIntent('{"action":"publication","targets":[{"kind":"job","id":"original"}]}',context));
  h.store.createJob('original','owner','blog','AURA source',{rawText:'AURA source',urls:[],rawPaths:[],hasMedia:false});
  h.store.updateJob('original',{status:'complete',result_json:'{"slug":"aura","mediaId":"existing-draft"}'});
  try {
    await h.send('把上一篇结论更新一下，再同步两边');
    assert.equal(h.calls[0][3],'original');assert.equal(h.store.recentJobs('owner').length,1);
    assert.equal(h.store.job('original')?.instruction,'把上一篇结论更新一下，再同步两边');
    assert.equal(h.store.job('original')?.result_json,'{"slug":"aura","mediaId":"existing-draft"}');
    const context=(h.router as any).intentContext('owner',[]);
    h.store.receive('attached','owner','blog',[{type:1,text_item:{text:'AURA source'}}]);h.store.attachInbox(['attached'],'original');
    const linked=(h.router as any).intentContext('owner',[]);
    assert.deepEqual(parseIntent('{"action":"publication","targets":[{"kind":"message","id":"attached"}]}',linked),{action:'publication',targets:[{kind:'job',id:'original'}]});
    assert.throws(()=>parseIntent('{"action":"publication","targets":[{"kind":"job","id":"someone-else"}]}',context),/不属于/);
  }finally{h.close();}
});

test('text and voice retries are understood through the same model decision and preserve the source',async()=>{
  let decisions=0;
  const h=harness(async(_prompt,context)=>{decisions++;return parseIntent('{"action":"retry","jobIds":["original"]}',context);});
  h.store.createJob('original','owner','blog','Original content',{rawText:'full source',urls:[],rawPaths:[],hasMedia:false});
  try {
    for(const voice of [false,true]){
      h.store.updateJob('original',{status:'failed'});await h.send('重试一下',voice);
    }
    assert.equal(decisions,2);assert.equal(h.calls.length,2);
    for(const call of h.calls){assert.equal(call[1],'Original content');assert.equal(call[3],'original');}
    assert.equal(h.store.recentJobs('owner').length,1);
  }finally{h.close();}
});

test('progress questions receive the model answer to that question without running a publishing task',async()=>{
  const h=harness(async()=>({action:'reply',text:'AURA 的 Blog 已核验，公众号保留旧凭证，当前状态还无法核验。'}));
  try {
    await h.send('刚才那篇现在到底到哪步了？');assert.equal(h.calls.length,0);
    assert.match(h.replies.at(-1)!,/AURA/);assert.equal(h.store.recentJobs('owner').length,0);
    assert(h.store.recentReplies('owner','blog','codex').some(r=>r.text.includes('AURA')));
  }finally{h.close();}
});

test('a model outage retains the original message for recovery rather than inventing user restrictions',async()=>{
  const h=harness(async()=>{throw new Error('offline');});
  try {
    await h.send('https://github.com/example/new-source');assert.equal(h.calls.length,0);
    assert.equal(h.store.pendingInbox().length,1);assert.equal(h.store.recentJobs('owner').length,0);
    assert(!h.replies.join('').includes('不部署'));assert(!h.replies.join('').includes('未授权'));
  }finally{h.close();}
});

test('conversation context survives restart and is scoped by user, workspace and backend',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'heinu1-context-store-')),file=path.join(root,'sessions.db');let store=new SessionStore(file,'codex');
  try {
    store.receive('source','owner','blog',[{type:1,text_item:{text:'GEOHunter source'}}]);
    store.rememberReply('owner','blog','codex','草稿已完成。');
    store.receive('other-user','someone-else','blog',[{type:1,text_item:{text:'private'}}]);
    store.receive('other-workspace','owner','home',[{type:1,text_item:{text:'private'}}]);
    store.savePreferences('owner',{provider:'claude',codexModel:'',reasoningEffort:'medium',modelRouting:'auto'});
    store.receive('other-provider','owner','blog',[{type:1,text_item:{text:'private'}}]);
    store.close();store=new SessionStore(file,'codex');
    assert.deepEqual(store.recentMessages('owner','blog','codex').map(m=>m.id),['source']);
    assert.equal(store.recentReplies('owner','blog','codex')[0].text,'草稿已完成。');
  }finally{store.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('/stop cancels a message still being understood and a delayed decision cannot start publication',async()=>{
  let finish:(value:Awaited<ReturnType<typeof classifyIntent>>)=>void=()=>{};
  let announce:()=>void=()=>{};const started=new Promise<void>(resolve=>{announce=resolve;});
  const h=harness(async()=>{announce();return new Promise(resolve=>{finish=resolve;});});
  try {
    const pending=h.router.handle({message_id:901,from_user_id:'owner',context_token:'context',item_list:[{type:1,text_item:{text:'new source'}}]});
    await started;
    await h.router.handle({message_id:902,from_user_id:'owner',context_token:'context',item_list:[{type:1,text_item:{text:'/stop'}}]});
    finish({action:'reply',text:'delayed answer'});await pending;
    assert.equal(h.calls.length,0);assert.equal(h.store.pendingInbox().length,0);
    assert(!h.replies.includes('delayed answer'));assert.equal((h.router as any).turns.size,0);
  }finally{h.close();}
});
