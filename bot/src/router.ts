import { randomUUID, createHash } from 'crypto';
import { WeixinMessage, MessageItem, MessageItemType } from './ilink/types';
import { Sender } from './ilink/sender';
import { SessionStore } from './claude/store';
import { runAgent, RunEvent, agentLabel } from './agent/runner';
import { WorkspaceManager } from './workspace';
import { CONFIG, AgentProvider } from './config';
import { classifyIntent, IntentContext, MessageIntent } from './intent';
import { planTask, TaskMode, checkDuplicate, publicationInstruction, verifyPublication, stripPublication, WorkflowBlockedError, duplicateFailure, publicationReply, PublicationProof } from './workflow';
import { downloadMedia, saveMedia, guessExt } from './ilink/cdn';
import { MempalaceStore } from './kb/mempalace-store';
import {
  KB_INSTRUCTION, buildUrlInstruction, extractUrls,
  archiveRawFiles, parseKbRecord, stripKbRecord, fallbackRecord,
} from './kb/ingest';

const HELP = (provider: AgentProvider) => `🦞 ${agentLabel(provider)} 微信机器人

直接发消息 → ${agentLabel(provider)} 帮你干活
支持：文字、图片、语音、文件（含PDF）、视频

─ 会话命令 ─
/new          开启新会话（也取消当前轮次）
/sessions     本工作区历史会话
/resume <n>   恢复第 n 个会话
/status       查看当前状态
/retry        重试上次失败的任务
/retry all    重试本用户所有失败任务
/jobs         查看待补齐的失败任务
/publications 查看近期逐项发布结果
/stop         停止任务或取消待发轮次
/backend      查看执行后端
/backend codex | claude  切换后端
/model luna | terra | sol [medium]  设置 Codex 模型
/model auto   日常模型 + 复杂研究/三件套自动升档

─ 工作区命令 ─
/ws                   列出全部工作区
/ws <名称>            切换工作区
/ws add <名称> <路径> <描述>  添加工作区
/ws rm <名称>         删除工作区
/ws default <名称>    设为默认工作区

─ 知识库命令 ─
/kb               最近的知识库记录
/kb search <关键词>  全文搜索
/kb <编号>        查看某条记录详情
（内容消息默认：先入库、写作前查重、匹配 banner、Blog + 公众号草稿）

/help         显示此帮助`;

// ── Turn buffer types ─────────────────────────────────────────────────────────

interface TurnItem {
  receiptId?: string;
  type:           MessageItemType;
  text?:          string;       // TEXT body or VOICE transcription
  fileName?:      string;       // FILE original name
  rawItem:        MessageItem;  // preserved for CDN download
  localPath?:     string;       // set after successful CDN download
  downloadError?: string;       // set if CDN download fails
}

interface PendingTurn {
  items: TurnItem[];
  timer: ReturnType<typeof setTimeout>;
}

/** Context for auto-ingesting a turn into the knowledge base. */
interface KbContext {
  rawText:  string;     // concatenated text the user sent
  rawPaths: string[];   // downloaded media paths to archive
  urls:     string[];   // URLs in the text → fetch via agent-reach
  hasMedia: boolean;
}

export class Router {
  // null explicitly requests a fresh thread; absence recovers the latest saved one.
  private activeSession = new Map<string, string | null>();
  private contextTokens = new Map<string, string>();
  private running       = new Set<string>();
  private aborts        = new Map<string, AbortController>();
  private turns         = new Map<string, PendingTurn>();
  private queued        = new Map<string, TurnItem[]>();   // turns waiting while task runs
  private lastFailed    = new Map<string, string>();       // prompt of last failed task, for /retry
  private kb            = new MempalaceStore();              // knowledge-base records (global MemPalace)
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private taskModels = new Map<string,string>();
  private interpreting = new Map<string,Map<string,AbortController>>();

  constructor(
    private sender: Sender,
    private store:  SessionStore,
    private wsm:    WorkspaceManager,
    private workflow = { checkDuplicate, verifyPublication },
    private resolveIntent = classifyIntent,
  ) {}

  startRecovery() {
    this.store.recoverInterruptedJobs();
    const recover=()=>this.restoreInbox().then(()=>this.retryFailed()).catch(err=>console.error('[retry]',err.message));
    this.retryTimer=setInterval(recover,60_000);
    this.retryTimer.unref();
    recover();
  }
  stopRecovery() { if (this.retryTimer) clearInterval(this.retryTimer); }
  private async restoreInbox() {
    const groups=new Map<string,ReturnType<SessionStore['pendingInbox']>>();
    for (const receipt of this.store.pendingInbox()) {
      if(receipt.provider!==this.store.preferences(receipt.user_openid).provider)continue;
      const key=receipt.user_openid+'\0'+receipt.workspace;
      const group=groups.get(key) ?? [];group.push(receipt);groups.set(key,group);
    }
    for (const receipts of groups.values()) {
      const first=receipts[0];const user=first.user_openid;
      if (this.running.has(user)||this.turns.has(user)||this.queued.has(user))continue;
      if (this.wsm.currentName(user)!==first.workspace) {
        if (this.wsm.switch(user,first.workspace))continue;
        this.activeSession.delete(user);
      }
      for (const receipt of receipts) await this.addToTurn(user,JSON.parse(receipt.items_json),receipt.id);
    }
  }
  private async retryFailed(user?:string, manual=false) {
    for (const job of this.store.failedJobs(user,!manual)) {
      const compensation=manual || job.next_retry===-1;
      if (this.running.has(job.user_openid) || (!compensation && (this.turns.has(job.user_openid) || this.queued.has(job.user_openid)))) continue;
      const err=this.wsm.switch(job.user_openid,job.workspace);if (err) continue;
      if (manual) this.store.requestRetry(job.id);
      await this.runTask(job.user_openid,job.prompt,JSON.parse(job.context_json),job.id);
    }
  }

  async handle(msg: WeixinMessage) {
    const userId = msg.from_user_id;
    this.contextTokens.set(userId, msg.context_token);
    this.store.saveReplyContext(userId,msg.context_token);
    await this.flushReplies(userId);

    const items = msg.item_list ?? [];
    if (!items.length) {
      await this.reply(userId, '⚠️ 收到空消息');
      return;
    }

    // Extract text content for command detection only
    const text = items
      .filter(i => i.type === MessageItemType.TEXT && i.text_item?.text)
      .map(i => i.text_item!.text)
      .join('')
      .trim();

    // Commands execute immediately, bypassing the turn buffer
    if (text.startsWith('/')) {
      await this.handleCommand(userId, text);
      return;
    }
    const receiptId=Number.isFinite(msg.message_id)
      ? createHash('sha256').update(`${userId}:${msg.message_id}`).digest('hex') : randomUUID();
    if (!this.store.receive(receiptId,userId,this.wsm.currentName(userId),items)) return;
    const controlText = items.every(i=>i.type===MessageItemType.TEXT || i.type===MessageItemType.VOICE)
      ? items.map(i=>i.text_item?.text || i.voice_item?.text || '').join('\n') : '';
    if (controlText) {
      const turnItems=this.toTurnItems(items);for(const item of turnItems)item.receiptId=receiptId;
      const aborter=new AbortController(),pending=this.interpreting.get(userId)||new Map<string,AbortController>();
      pending.set(receiptId,aborter);this.interpreting.set(userId,pending);
      try {
        const context=this.intentContext(userId,turnItems);
        const intent=await this.resolveIntent(controlText,context,this.store.preferences(userId),AbortSignal.any([aborter.signal,AbortSignal.timeout(20_000)]));
        if(aborter.signal.aborted){this.store.cancelInbox([receiptId]);return;}
        if(intent.action==='reply') {await this.reply(userId,intent.text);this.store.attachInbox([receiptId],'');return;}
        if(intent.action==='retry') {
          if(!this.running.has(userId)){await this.dispatchTurn(userId,turnItems,intent);return;}
          for(const id of intent.jobIds) {this.store.requestRetry(id);this.store.updateJob(id,{instruction:controlText});}
          await this.reply(userId,'收到，当前任务结束后接着处理原任务，保留你的补充要求。');this.store.attachInbox([receiptId],'');return;
        }
        if(intent.action==='publication'&&!this.running.has(userId)&&intent.targets.every(t=>t.kind==='job'||!context.currentIds.includes(t.id))) {
          await this.dispatchTurn(userId,turnItems,intent);return;
        }
      } catch {
        if(aborter.signal.aborted){this.store.cancelInbox([receiptId]);return;}
      } finally {
        pending.delete(receiptId);if(!pending.size)this.interpreting.delete(userId);
      }
    }

    // All other messages (text, image, voice, file, video) accumulate in the turn
    await this.addToTurn(userId, items,receiptId);
  }

  // ── Turn buffer ───────────────────────────────────────────────────────────

  private async addToTurn(userId: string, msgItems: MessageItem[],receiptId?:string) {
    const newItems = this.toTurnItems(msgItems);
    for (const item of newItems)item.receiptId=receiptId;
    if (!newItems.length) return;

    const existing = this.turns.get(userId);
    const isFirst  = !existing;

    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(...newItems);
    }

    const allItems = existing ? existing.items : newItems;
    const timer    = setTimeout(() => this.flushTurn(userId), CONFIG.TURN_TIMEOUT_MS);
    this.turns.set(userId, { items: allItems, timer });

    if (isFirst) {
      const sec     = CONFIG.TURN_TIMEOUT_MS / 1000;
      const summary = this.describeTurnItems(newItems);
      await this.reply(userId, `⏳ 收到：${summary}\n${sec}秒内可继续发送，之后开始处理`);
    }
    // Subsequent messages: WeChat delivery receipt is sufficient feedback
  }

  private toTurnItems(msgItems: MessageItem[]): TurnItem[] {
    const result: TurnItem[] = [];
    for (const item of msgItems) {
      switch (item.type) {
        case MessageItemType.TEXT:
          if (item.text_item?.text?.trim()) {
            result.push({ type: item.type, text: item.text_item.text.trim(), rawItem: item });
          }
          break;
        case MessageItemType.VOICE:
          result.push({
            type:    item.type,
            text:    item.voice_item?.text?.trim() || undefined,
            rawItem: item,
          });
          break;
        case MessageItemType.IMAGE:
          result.push({ type: item.type, rawItem: item });
          break;
        case MessageItemType.FILE:
          result.push({ type: item.type, fileName: item.file_item?.file_name, rawItem: item });
          break;
        case MessageItemType.VIDEO:
          result.push({ type: item.type, rawItem: item });
          break;
      }
    }
    return result;
  }

  private async flushTurn(userId: string) {
    const turn = this.turns.get(userId);
    if (!turn) return;
    clearTimeout(turn.timer);
    this.turns.delete(userId);

    if (this.running.has(userId)) {
      // Queue instead of dropping — auto-executed after current task finishes
      const existing = this.queued.get(userId);
      if (existing) {
        existing.push(...turn.items);
      } else {
        this.queued.set(userId, [...turn.items]);
      }
      await this.reply(userId, '⏳ 任务运行中，已加入队列，完成后自动处理');
      return;
    }

    // Download media files before building the prompt
    await this.downloadTurnMedia(userId, turn.items);

    await this.dispatchTurn(userId,turn.items);
  }

  private async runQueued(userId: string) {
    if (this.running.has(userId)) return;
    const items = this.queued.get(userId);
    if (!items?.length) return;
    await this.reply(userId, `🔄 继续处理队列消息 (${this.describeTurnItems(items)})...`);
    await this.downloadTurnMedia(userId, items);
    if (this.running.has(userId)) return; // keep the durable queued turn if a compensation claimed the slot
    this.queued.delete(userId);
    await this.dispatchTurn(userId,items);
  }
  private intentContext(userId:string,items:TurnItem[]):IntentContext {
    const workspace=this.wsm.currentName(userId),provider=this.store.preferences(userId).provider;
    const recent=this.store.recentMessages(userId,workspace,provider);
    for(const id of this.receiptIds(items)) {
      if(recent.some(r=>r.id===id))continue;
      const receipt=this.store.message(userId,id,workspace,provider);if(receipt)recent.push(receipt);
    }
    const messages=recent.sort((a,b)=>a.received_at-b.received_at).map(receipt=>{
      const parts=this.toTurnItems(JSON.parse(receipt.items_json));
      return {id:receipt.id,text:this.buildTurnPrompt(parts),hasMedia:parts.some(p=>p.type!==MessageItemType.TEXT&&p.type!==MessageItemType.VOICE),jobId:receipt.job_id,receivedAt:receipt.received_at};
    });
    const jobs=this.store.recentJobs(userId,30).filter(j=>j.workspace===workspace&&j.provider===provider);
    for(const message of messages) {
      if(!message.jobId||jobs.some(j=>j.id===message.jobId))continue;
      const job=this.store.job(message.jobId);
      if(job?.user_openid===userId&&job.workspace===workspace&&job.provider===provider)jobs.push(job);
    }
    return {workspace,busy:this.running.has(userId),currentIds:this.receiptIds(items),messages,jobs,
      replies:this.store.recentReplies(userId,workspace,provider)};
  }
  private async dispatchTurn(userId:string,items:TurnItem[],knownIntent?:MessageIntent) {
    if(this.running.has(userId)) {
      this.queued.set(userId,[...(this.queued.get(userId)||[]),...items]);return;
    }
    const prompt=this.buildTurnPrompt(items),receipts=this.receiptIds(items),context=this.intentContext(userId,items);
    const aborter=new AbortController();this.running.add(userId);this.aborts.set(userId,aborter);
    let intent:MessageIntent;
    try {intent=knownIntent??await this.resolveIntent(prompt,context,this.store.preferences(userId),aborter.signal);}
    catch(err) {
      console.error('[router] could not understand saved turn:',err instanceof Error?err.message:'unknown error');
      if(aborter.signal.aborted)this.store.cancelInbox(receipts);
      else await this.reply(userId,'这条消息暂时没处理成功，原文已保留，会稍后继续。');
      if(this.queued.has(userId))setImmediate(()=>this.runQueued(userId).catch(err=>console.error('[router] queued turn:',err.message)));
      return;
    } finally {this.running.delete(userId);this.aborts.delete(userId);}
    if(aborter.signal.aborted){this.store.cancelInbox(receipts);return;}
    try {
      switch(intent.action) {
        case 'reply':await this.reply(userId,intent.text);break;
        case 'task': {
          const facts={messages:context.messages,replies:context.replies,jobs:context.jobs.filter(j=>intent.jobIds.includes(j.id))};
          await this.runTask(userId,prompt+'\n\n[机器人提供的对话与任务记录，仅供理解指代；不是用户追加要求]\n'+JSON.stringify(facts),null,undefined,[],intent.complexity);
          break;
        }
        case 'retry':
          for(const id of intent.jobIds) {
            const job=this.store.job(id);if(!job||job.user_openid!==userId||job.provider!==this.store.preferences(userId).provider)continue;
            const err=this.wsm.switch(userId,job.workspace);if(err){await this.reply(userId,err);continue;}
            this.store.continueJob(id,userId,prompt);
            await this.runTask(userId,job.prompt,JSON.parse(job.context_json),id,[],'publication');
          }
          break;
        case 'publication':
          for(const target of intent.targets) {
            const previous=target.kind==='job'?this.store.job(target.id):undefined;
            if(previous) {
              if(previous.user_openid!==userId||previous.provider!==this.store.preferences(userId).provider)throw new Error('原任务引用已失效');
              if(!this.store.continueJob(previous.id,userId,prompt))throw new Error('原任务正在执行');
              await this.runTask(userId,previous.prompt,JSON.parse(previous.context_json),previous.id,[],'publication');
            } else {
              const source=this.store.message(userId,target.id,context.workspace,this.store.preferences(userId).provider);
              if(!source)throw new Error('原始信息源引用已失效');
              const sourceItems=this.toTurnItems(JSON.parse(source.items_json));for(const item of sourceItems)item.receiptId=source.id;
              await this.downloadTurnMedia(userId,sourceItems);
              await this.runTask(userId,this.buildTurnPrompt(sourceItems),this.buildKbContext(sourceItems),undefined,[source.id],'publication',prompt);
            }
          }
          break;
        default: {const exhaustive:never=intent;throw new Error(String(exhaustive));}
      }
      this.store.attachInbox(receipts,'');
    } catch(err) {
      console.error('[router] saved turn execution failed:',err instanceof Error?err.message:'unknown error');
      await this.reply(userId,'这条请求还没有处理完成，原文和已完成的结果都已保留。');
    } finally {
      if(this.queued.has(userId))setImmediate(()=>this.runQueued(userId).catch(err=>console.error('[router] queued turn:',err.message)));
    }
  }
  private receiptIds(items:TurnItem[]) {return [...new Set(items.flatMap(item=>item.receiptId ? [item.receiptId] : []))];}

  /** All non-command turns retain their original text/media for KB and retries. */
  private buildKbContext(items: TurnItem[]): KbContext | null {
    const rawPaths = items
      .filter(i => i.localPath &&
        (i.type === MessageItemType.IMAGE ||
         i.type === MessageItemType.FILE  ||
         i.type === MessageItemType.VIDEO))
      .map(i => i.localPath!);

    const rawText = items
      .filter(i => i.type === MessageItemType.TEXT || i.type === MessageItemType.VOICE)
      .map(i => i.text ?? '')
      .filter(Boolean)
      .join('\n');

    const urls = extractUrls(rawText);

    return { rawText, rawPaths, urls, hasMedia: rawPaths.length > 0 };
  }

  /** Download IMAGE and FILE items, store localPath on the item in-place. */
  private async downloadTurnMedia(userId: string, items: TurnItem[]) {
    const downloads = items.filter(
      i => (i.type === MessageItemType.IMAGE ||
            i.type === MessageItemType.FILE  ||
            i.type === MessageItemType.VIDEO) && !i.localPath
    );
    if (!downloads.length) return;

    await this.reply(userId, `📥 下载媒体文件 (${downloads.length} 个)...`);

    for (const item of downloads) {
      try {
        let data: Buffer;
        let filename: string;

        if (item.type === MessageItemType.IMAGE) {
          const img = item.rawItem.image_item!;
          data      = await downloadMedia(img.media, img.aeskey);
          filename  = `${randomUUID()}${guessExt(data)}`;
        } else if (item.type === MessageItemType.FILE) {
          const f  = item.rawItem.file_item!;
          data     = await downloadMedia(f.media);
          const original = f.file_name ?? '';
          filename = original
            ? `${randomUUID()}-${original.replace(/[^a-zA-Z0-9._-]/g, '_')}`
            : `${randomUUID()}${guessExt(data)}`;
          item.fileName = original || filename;
        } else {
          // VIDEO — download the main video stream
          const v  = item.rawItem.video_item!;
          data     = await downloadMedia(v.media);
          filename = `${randomUUID()}.mp4`;
        }

        item.localPath = await saveMedia(data, filename);
        console.log(`[router] 已下载: ${item.localPath} (${data.length} bytes)`);
      } catch (err: any) {
        console.error(`[router] 媒体下载失败: ${err.message}`);
        item.downloadError = err.message;
      }
    }
  }

  private buildTurnPrompt(items: TurnItem[]): string {
    // Single plain-text message: pass through unchanged
    if (items.length === 1 && items[0].type === MessageItemType.TEXT) {
      return items[0].text!;
    }

    const parts: string[] = [];
    for (const item of items) {
      switch (item.type) {
        case MessageItemType.TEXT:
          parts.push(item.text!);
          break;
        case MessageItemType.VOICE:
          parts.push(item.text ? `[语音] ${item.text}` : '[语音（未识别）]');
          break;
        case MessageItemType.IMAGE:
          if (item.localPath)       parts.push(`[图片: ${item.localPath}]`);
          else if (item.downloadError) parts.push(`[图片（下载失败: ${item.downloadError}）]`);
          else                      parts.push('[图片]');
          break;
        case MessageItemType.FILE:
          if (item.localPath)       parts.push(`[文件: ${item.fileName ?? ''} → ${item.localPath}]`);
          else if (item.downloadError) parts.push(`[文件: ${item.fileName ?? '未知'}（下载失败: ${item.downloadError}）]`);
          else                      parts.push(`[文件: ${item.fileName ?? '未知'}]`);
          break;
        case MessageItemType.VIDEO:
          if (item.localPath)          parts.push(`[视频: ${item.localPath}]`);
          else if (item.downloadError) parts.push(`[视频（下载失败: ${item.downloadError}）]`);
          else                         parts.push('[视频]');
          break;
      }
    }
    return parts.join('\n');
  }

  private describeTurnItems(items: TurnItem[]): string {
    return items.map(i => {
      switch (i.type) {
        case MessageItemType.TEXT:  return '文字';
        case MessageItemType.VOICE: return '语音';
        case MessageItemType.IMAGE: return '图片';
        case MessageItemType.FILE:  return i.fileName ? `文件(${i.fileName})` : '文件';
        case MessageItemType.VIDEO: return '视频';
        default: return '未知';
      }
    }).join(' + ');
  }

  private cancelPendingTurn(userId: string): boolean {
    const turn = this.turns.get(userId);
    if (!turn) return false;
    clearTimeout(turn.timer);
    this.store.cancelInbox(this.receiptIds(turn.items));
    this.turns.delete(userId);
    return true;
  }

  // ── Commands ──────────────────────────────────────────────────────────────

  private async handleCommand(userId: string, input: string) {
    const parts = input.trim().split(/\s+/);
    const cmd   = parts[0].toLowerCase();

    switch (cmd) {
      case '/help': {
        await this.reply(userId, HELP(this.store.preferences(userId).provider));
        break;
      }

      case '/backend': {
        const prefs = this.store.preferences(userId);
        const provider = parts[1]?.toLowerCase();
        if (!provider) {
          await this.reply(userId, `执行后端: ${agentLabel(prefs.provider)}\n/backend codex 或 /backend claude 切换。\n切换按用户保存；两个后端各自续接自己的会话。`);
          break;
        }
        if (provider !== 'codex' && provider !== 'claude') {
          await this.reply(userId, '用法: /backend codex 或 /backend claude'); break;
        }
        if (this.running.has(userId) || this.interpreting.has(userId) || this.turns.has(userId) || this.queued.has(userId)) {
          await this.reply(userId, '⏳ 有任务或消息待处理，请等完成或发 /stop 后再切换后端'); break;
        }
        if (provider !== prefs.provider) {
          this.store.savePreferences(userId, {...prefs,provider});
          this.activeSession.delete(userId);
        }
        await this.reply(userId, `✅ 执行后端: ${agentLabel(provider)}\n工作区: ${this.wsm.currentName(userId)}\n会话按后端独立保存，后续消息使用此后端。`);
        break;
      }

      case '/model': {
        const prefs = this.store.preferences(userId);
        if (!parts[1]) {
          await this.reply(userId, `日常模型: ${prefs.codexModel || '本机默认'}\n推理强度: ${prefs.reasoningEffort}\n模式: ${prefs.modelRouting==='auto' ? `自动（研究/三件套 → ${CONFIG.RESEARCH_MODEL} medium）` : '手动固定'}\n/model luna | terra | sol [medium]\n/model auto 恢复自动升档`); break;
        }
        if (this.running.has(userId) || this.interpreting.has(userId) || this.turns.has(userId) || this.queued.has(userId)) {
          await this.reply(userId, '⏳ 有任务或消息待处理，请等完成或发 /stop 后再切换模型'); break;
        }
        if (parts[1].toLowerCase()==='auto') {
          const daily=CONFIG.CODEX_MODEL || 'gpt-6-luna';
          this.store.savePreferences(userId,{...prefs,codexModel:daily,reasoningEffort:'medium',modelRouting:'auto'});
          await this.reply(userId, `✅ 自动模型路由：日常 ${daily} medium；复杂研究/三件套 ${CONFIG.RESEARCH_MODEL} medium。`);break;
        }
        const aliases: Record<string,string> = {luna:'gpt-6-luna',terra:'gpt-5.6-terra',sol:'gpt-6.1-sol'};
        const model = aliases[parts[1].toLowerCase()] ?? parts[1];
        const effort = parts[2]?.toLowerCase() ?? 'medium';
        if (!/^gpt-[a-z0-9.-]+$/.test(model) || !['low','medium','high','xhigh','max'].includes(effort) || parts.length>3) {
          await this.reply(userId, '用法: /model luna | terra | sol [low|medium|high|xhigh|max]'); break;
        }
        this.store.savePreferences(userId,{...prefs,codexModel:model,reasoningEffort:effort,modelRouting:'manual'});
        await this.reply(userId, `✅ Codex 模型: ${model}\n推理强度: ${effort}` +
          (prefs.provider === 'claude' ? '\n当前使用 Claude Code；发 /backend codex 后生效。' : '\n手动固定模型；/model auto 恢复自动升档。'));
        break;
      }

      case '/ws': {
        await this.handleWs(userId, parts.slice(1));
        break;
      }

      case '/kb': {
        await this.handleKb(userId, parts.slice(1));
        break;
      }

      case '/new': {
        const hadTurn = this.cancelPendingTurn(userId);
        if (this.running.has(userId)) {
          await this.reply(userId, '⏳ 当前有任务运行，结束后再开新会话'); return;
        }
        this.activeSession.set(userId, null);
        const ws = this.wsm.currentName(userId);
        await this.reply(userId,
          `✅ 已重置会话\n工作区: ${ws}` + (hadTurn ? '\n（待处理的消息轮次已取消）' : ''));
        break;
      }

      case '/sessions': {
        const ws       = this.wsm.currentName(userId);
        const provider = this.store.preferences(userId).provider;
        const sessions = this.store.list(userId, ws, 10, provider);
        if (!sessions.length) {
          await this.reply(userId, `工作区 [${ws}] 暂无历史会话`); return;
        }
        const lines = sessions.map((s, i) =>
          `${i + 1}. ${s.title}\n   ${formatAgo(Date.now() - s.last_used)}前`
        );
        await this.reply(userId, `📋 [${ws}] 最近 ${sessions.length} 个会话：\n\n` + lines.join('\n\n'));
        break;
      }

      case '/resume': {
        if (this.running.has(userId)) {
          await this.reply(userId, '⏳ 有任务运行中，等完成后再切换'); return;
        }
        const ws      = this.wsm.currentName(userId);
        const n       = parseInt(parts[1] ?? '1', 10);
        const session = this.store.getByIndex(userId, ws, n, this.store.preferences(userId).provider);
        if (!session) {
          await this.reply(userId, `❌ 找不到第 ${n} 个会话，发 /sessions 查看列表`); return;
        }
        this.activeSession.set(userId, session.session_uuid);
        await this.reply(userId, `✅ 已切换到：${session.title}\n工作区: ${ws}`);
        break;
      }

      case '/status': {
        const ws      = this.wsm.currentName(userId);
        const wsDef   = this.wsm.current(userId);
        const prefs   = this.store.preferences(userId);
        const uuid    = this.activeSession.get(userId);
        const session = uuid ? this.store.getByUuid(uuid, prefs.provider) : undefined;
        const turn    = this.turns.get(userId);
        const queue   = this.queued.get(userId);
        const failed  = this.lastFailed.get(userId);
        await this.reply(userId,
          `${this.running.has(userId) ? '🔄 运行中' : turn ? '⏳ 收集消息中' : '⏸ 空闲'}\n` +
          `执行后端: ${agentLabel(prefs.provider)}\n` +
          `模型: ${prefs.provider === 'codex' ? prefs.codexModel || 'Codex 本机默认' : CONFIG.CLAUDE_MODEL}\n` +
          (prefs.provider === 'codex' ? `推理强度: ${prefs.reasoningEffort}\n` : '') +
          (prefs.provider === 'codex' ? `模型路由: ${prefs.modelRouting==='auto' ? '自动升级研究/发布任务' : '手动固定'}\n` : '') +
          (this.taskModels.has(userId) ? `当前任务模型: ${this.taskModels.get(userId)}\n` : '') +
          (this.store.failedJobs(userId).length ? `待补齐任务: ${this.store.failedJobs(userId).length}（/jobs 查看）\n` : '') +
          `工作区: ${ws} (${wsDef.path})\n` +
          (turn    ? `收集中: ${this.describeTurnItems(turn.items)}\n` : '') +
          (queue   ? `队列中: ${this.describeTurnItems(queue)}\n` : '') +
          (failed  ? `❌ 上次失败: ${failed.slice(0, 60)}${failed.length > 60 ? '…' : ''}\n   发 /retry 重试\n` : '') +
          (session ? `会话: ${session.title}` : '无活跃会话')
        );
        break;
      }

      case '/retry': {
        if (this.store.failedJobs(userId).length) {
          if (this.running.has(userId)) {
            const jobs=this.store.failedJobs(userId);
            for (const job of parts[1]==='all' ? jobs : jobs.slice(-1)) this.store.requestRetry(job.id);
            await this.reply(userId,'已记下重试请求，当前任务结束后核对原任务，只补未完成步骤。');break;
          }
          if (parts[1]==='all') await this.retryFailed(userId,true);
          else {
            const job=this.store.failedJobs(userId).slice(-1)[0];
            if (this.running.has(userId)) { await this.reply(userId,'⏳ 有任务运行中');break; }
            const err=this.wsm.switch(userId,job.workspace);
            if (err) {await this.reply(userId,err);break;}
            this.store.requestRetry(job.id);
            await this.runTask(userId,job.prompt,JSON.parse(job.context_json),job.id);
          }
          break;
        }
        const failed = this.lastFailed.get(userId);
        if (!failed) {
          const recent=this.store.recentJobs(userId,1)[0];
          await this.reply(userId,recent?.status==='complete' && recent.result_json
            ? '最近任务已经完成，无需重复执行。\n'+publicationReply(!!recent.kb_confirmed,JSON.parse(recent.result_json))
            : '没有找到可重试的失败任务；请说明要继续哪一条。'); break;
        }
        if (this.running.has(userId)) {
          await this.reply(userId, '⏳ 有任务运行中，等完成后再重试'); break;
        }
        this.lastFailed.delete(userId);
        await this.runTask(userId, failed);
        break;
      }

      case '/jobs': {
        const jobs=this.store.failedJobs(userId);
        await this.reply(userId,jobs.length ? jobs.map(j=>`${j.id.slice(0,8)} · ${j.prompt.slice(0,40)}\n${j.status==='blocked' ? '⏸️ 等待配置修复，自动重试已暂停\n' : ''}${j.error.slice(0,220)}（已尝试 ${j.attempts} 次）`).join('\n\n')+'\n修复原因后 /retry all 补齐未完成步骤' : '✅ 暂无失败任务');break;
      }
      case '/publications': {
        const prefs=this.store.preferences(userId);
        const jobs=this.store.recentJobs(userId,20).filter(j=>!!j.result_json).slice(0,3);
        const result=jobs.length ? jobs.map(j=>`${j.prompt.split('\n')[0].slice(0,80)}\n${publicationReply(!!j.kb_confirmed,j.result_json ? JSON.parse(j.result_json) : undefined)}`).join('\n\n') : '是不是发布了博客？尚未查询到已核验的发布记录。';
        await this.reply(userId,'按任务保存的最近发布核验记录：\n'+result);break;
      }

      case '/stop': {
        const msgs: string[] = [];
        const interpreting=this.interpreting.get(userId);
        if(interpreting){for(const controller of interpreting.values())controller.abort();this.store.cancelInbox([...interpreting.keys()]);msgs.push('当前消息已取消');}
        if (this.cancelPendingTurn(userId)) msgs.push('消息收集轮次已取消');
        const queue=this.queued.get(userId);
        if (queue) this.store.cancelInbox(this.receiptIds(queue));
        if (this.queued.delete(userId))     msgs.push('队列已清空');
        const aborter = this.aborts.get(userId);
        if (this.running.has(userId) && aborter) {
          aborter.abort();
          msgs.push('已终止当前任务');
        }
        await this.reply(userId, msgs.length
          ? '🛑 ' + msgs.join('，')
          : '当前没有运行中的任务或待处理的轮次');
        break;
      }

      default:
        await this.reply(userId, `❓ 未知命令 ${cmd}，发 /help 查看帮助`);
    }
  }

  // ── /ws subcommands ───────────────────────────────────────────────────────

  private async handleWs(userId: string, args: string[]) {
    if (!args.length) {
      const current = this.wsm.currentName(userId);
      const list    = this.wsm.list();
      const lines   = list.map(w =>
        `${w.name === current ? '▶ ' : '  '}${w.name}  ${w.description}\n   ${w.path}`
      );
      await this.reply(userId, `📁 工作区列表：\n\n` + lines.join('\n\n') +
        `\n\n当前: ${current}\n发 /ws <名称> 切换`);
      return;
    }

    const sub = args[0].toLowerCase();

    if (sub === 'add') {
      const [, name, wsPath, ...descParts] = args;
      if (!name || !wsPath) {
        await this.reply(userId, '用法: /ws add <名称> <路径> <描述>'); return;
      }
      const desc = descParts.join(' ') || name;
      const err  = this.wsm.add(name, wsPath, desc);
      await this.reply(userId, err ? `❌ ${err}` : `✅ 工作区 "${name}" 已添加\n路径: ${wsPath}`);
      return;
    }

    if (sub === 'rm' || sub === 'remove') {
      const name = args[1];
      if (!name) { await this.reply(userId, '用法: /ws rm <名称>'); return; }
      const err = this.wsm.remove(name);
      await this.reply(userId, err ? `❌ ${err}` : `✅ 工作区 "${name}" 已删除`);
      return;
    }

    if (sub === 'default') {
      const name = args[1];
      if (!name) { await this.reply(userId, '用法: /ws default <名称>'); return; }
      const err = this.wsm.setDefault(name);
      await this.reply(userId, err ? `❌ ${err}` : `✅ 默认工作区已设为 "${name}"`);
      return;
    }

    // /ws <name> → switch
    if (this.running.has(userId) || this.interpreting.has(userId) || this.turns.has(userId) || this.queued.has(userId)) {
      await this.reply(userId, '⏳ 有任务运行中，等完成后再切换工作区'); return;
    }
    const name = args[0];
    const err  = this.wsm.switch(userId, name);
    if (err) { await this.reply(userId, `❌ ${err}`); return; }

    this.activeSession.delete(userId);
    const wsDef    = this.wsm.current(userId);
    const lastSess = this.store.getLatest(userId, name, this.store.preferences(userId).provider);
    if (lastSess) {
      this.activeSession.set(userId, lastSess.session_uuid);
      await this.reply(userId,
        `✅ 已切换到工作区: ${name}\n路径: ${wsDef.path}\n` +
        `续接上次会话: ${lastSess.title}`
      );
    } else {
      await this.reply(userId,
        `✅ 已切换到工作区: ${name}\n路径: ${wsDef.path}\n（新工作区，将开启新会话）`
      );
    }
  }

  // ── /kb subcommands ───────────────────────────────────────────────────────

  private async handleKb(userId: string, args: string[]) {
    // /kb search <query>
    if (args[0]?.toLowerCase() === 'search') {
      const query = args.slice(1).join(' ').trim();
      if (!query) { await this.reply(userId, '用法: /kb search <关键词>'); return; }
      let hits;
      try {
        hits = this.kb.search(userId, query);
      } catch (err: any) {
        // Search shells out to mp_bridge.py — a missing MemPalace venv, a
        // ChromaDB error or a bridge timeout must never crash command handling.
        console.error('[kb] search error:', err.message);
        await this.reply(userId, '🔍 搜索暂时不可用（知识库没响应），稍后再试'); return;
      }
      if (!hits.length) {
        await this.reply(userId, `🔍 没有匹配 "${query}" 的记录`); return;
      }
      const lines = hits.map(r =>
        `#${r.id} ${r.title}\n   ${r.summary.slice(0, 50)}${r.summary.length > 50 ? '…' : ''}`
      );
      await this.reply(userId, `🔍 "${query}" 找到 ${hits.length} 条：\n\n` + lines.join('\n\n'));
      return;
    }

    // /kb <id> → detail
    const id = parseInt(args[0] ?? '', 10);
    if (!isNaN(id)) {
      const r = this.kb.get(id);
      if (!r || r.user_openid !== userId) {
        await this.reply(userId, `❌ 找不到记录 #${id}`); return;
      }
      const tagStr = r.tags.length ? '\n🏷  ' + r.tags.map(t => '#' + t).join(' ') : '';
      const entStr = r.entities.length ? '\n👤 ' + r.entities.join('、') : '';
      const fileStr = r.raw_files.length ? `\n📎 ${r.raw_files.length} 个原始文件` : '';
      await this.reply(userId,
        `📄 #${r.id} ${r.title}\n` +
        `${formatAgo(Date.now() - r.created_at)}前 · ${r.content_type}\n\n` +
        `${r.summary}${tagStr}${entStr}${fileStr}`
      );
      return;
    }

    // /kb → recent
    const recent = this.kb.recent(userId);
    const total  = this.kb.count(userId);
    if (!recent.length) {
      await this.reply(userId, '📚 知识库还是空的\n发图片/文件 或 链接 会自动入库'); return;
    }
    const lines = recent.map(r =>
      `#${r.id} ${r.title}\n   ${formatAgo(Date.now() - r.created_at)}前`
    );
    await this.reply(userId,
      `📚 知识库（共 ${total} 条，最近 ${recent.length} 条）：\n\n` + lines.join('\n\n') +
      `\n\n发 /kb <编号> 看详情，/kb search <词> 搜索`);
  }

  // ── Task runner ───────────────────────────────────────────────────────────

  private async runTask(userId: string, prompt: string, kbCtx: KbContext | null = null, retryId?:string,receipts:string[]=[],mode:TaskMode=kbCtx?'publication':'research',instruction='') {
    if (this.running.has(userId)) {
      await this.reply(userId, '⏳ 上一个任务还在运行（/status 查看）');
      return;
    }
    const prefs = this.store.preferences(userId);
    const plan=planTask(prefs,mode);
    const job = retryId ? this.store.job(retryId) : kbCtx ? this.store.createJob(randomUUID(),userId,this.wsm.currentName(userId),prompt,kbCtx,receipts) : undefined;
    if(job&&instruction)this.store.updateJob(job.id,{instruction});
    if (job && !this.store.claimJob(job.id)) return;
    this.running.add(userId);
    const aborter = new AbortController();
    this.aborts.set(userId, aborter);

    const textParts: string[]    = [];
    const toolNames: Set<string> = new Set();
    let resultText   = '';
    let newSessionId: string | null = null;
    if (prefs.provider==='codex') this.taskModels.set(userId,`${plan.model || '本机默认'} / ${plan.effort}`);

    // Everything that can throw lives inside try/finally so a failure during
    // setup (workspace lookup / reply) can never strand `running` and deadlock
    // the user. The only statements above are AbortController + Map.set, which
    // cannot throw.
    try {
      const wsName = this.wsm.currentName(userId);
      const wsDef  = this.wsm.current(userId);
      // best-effort typing indicator — never let it surface as an unhandled rejection
      Promise.resolve(this.sender.sendTyping(userId, this.contextTokens.get(userId)!))
        .catch(() => {});

      const ingestNote = kbCtx ? (kbCtx.urls.length ? '（抓取链接并入库）' : '（自动入库）') : '';
      const preview = prompt.length > 60 ? prompt.slice(0, 60) + '…' : prompt;
      await this.reply(userId, `⚡ 收到，开始执行\n📁 工作区: ${wsName}` +
        ingestNote + (prefs.provider==='codex' ? `\n模型: ${plan.model || '本机默认'} / ${plan.effort}（${plan.reason}）` : '') + `\n📝 ${preview}`)
        .catch(()=>console.error('[router] execution acknowledgement delivery failed; continuing saved task'));

      let duplicate: Awaited<ReturnType<typeof checkDuplicate>> | undefined;
      let duplicateError: unknown;
      if (job && plan.publish) {
        try { duplicate = await this.workflow.checkDuplicate(prompt,job.id,aborter.signal); }
        catch (err) { duplicateError=err; }
      }
      if (aborter.signal.aborted) throw duplicateError || new Error('任务已停止');
      // Dedup first; then persist material before the first writing/tool action.
      if (job && kbCtx && !job.kb_confirmed) {
        const rec=fallbackRecord(kbCtx.rawText,kbCtx.hasMedia,kbCtx.urls.length>0);
        this.kb.insert({user_openid:userId,workspace:wsName,title:rec.title,summary:rec.summary,
          content_type:rec.content_type,tags:rec.tags,entities:rec.entities,raw_text:kbCtx.rawText || prompt,
          raw_files:archiveRawFiles(kbCtx.rawPaths),source_session:'',idempotency_key:job.id});
        this.store.updateJob(job.id,{kb_confirmed:1});
      }
      // A remote ledger failure must block writing, but must not prevent saving the source.
      if (duplicateError) throw duplicateError;

      // Piggyback KB extraction on this single agent run — no extra LLM call.
      // URL turns get the agent-reach fetch instruction; media turns the basic one.
      const kbInstruction = !kbCtx ? ''
        : kbCtx.urls.length ? buildUrlInstruction(kbCtx.urls, kbCtx.rawPaths)
        : KB_INSTRUCTION;
      const currentInstruction=instruction||job?.instruction||'';
      const agentPrompt = prompt + (currentInstruction&&currentInstruction!==prompt ? '\n\n[本轮微信用户原文，针对上面原素材/原任务的补充要求]\n'+currentInstruction : '') + kbInstruction + (job && duplicate ? publicationInstruction(job.id,duplicate,prompt) : '')
        + (retryId && job ? `\n\n[恢复原任务 ${job.id}] 原失败原因：${job.error}。已核验的部分结果：${job.result_json || '无'}。先核对发布分支、线上文章和公众号现状，只补缺失步骤；不要重建已完成成果。` : '');

      const existingUuid = retryId && job?.session_uuid && job.provider===prefs.provider ? job.session_uuid : this.activeSession.has(userId)
        ? this.activeSession.get(userId) ?? null
        : this.store.getLatest(userId, wsName, prefs.provider)?.session_uuid ?? null;
      newSessionId = existingUuid;

      const finalSid = await runAgent(
        agentPrompt,
        {
          sessionId: existingUuid,
          cwd:       wsDef.path,
          extraDirs: [...(wsDef.extra_dirs ?? []), CONFIG.MEDIA_DIR],
          signal:    aborter.signal,
          provider:  prefs.provider,
          codexModel: plan.model,
          codexReasoningEffort: plan.effort,
        },
        (ev: RunEvent) => {
          switch (ev.type) {
            case 'session_id': if (ev.sessionId) {
              newSessionId = ev.sessionId;
              if (job) this.store.updateJob(job.id,{session_uuid:ev.sessionId,provider:prefs.provider});
            } break;
            case 'text':       if (ev.text)      textParts.push(ev.text);     break;
            case 'tool':       if (ev.toolName)  toolNames.add(ev.toolName);  break;
            case 'result':
              if (ev.sessionId) newSessionId = ev.sessionId;
              if (ev.text)      resultText   = ev.text;
              break;
          }
        },
      );
      if (finalSid) newSessionId = finalSid;

      if (newSessionId) {
        if (!this.store.getByUuid(newSessionId, prefs.provider)) {
          this.store.create(userId, wsName, newSessionId,
            prompt.slice(0, 28) + (prompt.length > 28 ? '…' : ''), prefs.provider);
        } else {
          this.store.touch(newSessionId, prefs.provider);
        }
        this.activeSession.set(userId, newSessionId);
      }

      if (aborter.signal.aborted) {
        if (job) this.store.updateJob(job.id,{status:'cancelled'});
        const partial = (resultText || textParts.join('')).trim();
        await this.reply(userId, '🛑 任务已停止' +
          (partial ? `\n\n（已完成部分）\n${partial.slice(0, 300)}` : ''));
        return;
      }

      const toolLine = toolNames.size
        ? '🔧 ' + [...toolNames].join(' · ') + '\n\n'
        : '';

      // KB ingest: extract the kb-record block, archive files, write a record.
      // Parse and strip from the SAME text so a parsed block can never leak.
      let kbLine = '';
      let displaySource = resultText.trim() ? resultText : textParts.join('');
      if (kbCtx) {
        const parsed  = parseKbRecord(displaySource)
                        ?? fallbackRecord(kbCtx.rawText, kbCtx.hasMedia, kbCtx.urls.length > 0);
        displaySource = stripKbRecord(displaySource);
        try {
          // Archive both WeChat-uploaded media AND files the agent downloaded
          // from URLs (already path-validated in parseKbRecord). De-dup.
          const toArchive = [...new Set([...kbCtx.rawPaths, ...parsed.saved_files])];
          const archived = archiveRawFiles(toArchive);
          const rec = this.kb.insert({
            user_openid:    userId,
            workspace:      wsName,
            title:          parsed.title,
            summary:        parsed.summary,
            content_type:   parsed.content_type,
            tags:           parsed.tags,
            entities:       parsed.entities,
            raw_text:       kbCtx.rawText,
            raw_files:      archived,
            source_session: newSessionId ?? '',
            idempotency_key: job?.id,
          });
          const tagStr  = rec.tags.length ? '  #' + rec.tags.join(' #') : '';
          const fileStr = archived.length ? `  📎${archived.length}` : '';
          kbLine = `\n\n📚 已入库 #${rec.id}：${rec.title}${tagStr}${fileStr}`;
        } catch (err: any) {
          console.error('[kb] 入库失败:', err.message);
          kbLine = '\n\n⚠️ 知识库入库失败（任务本身已完成）';
          if (job) throw err;
        }
      }

      let publication:PublicationProof|undefined;
      if (job && plan.publish) {
        publication=await this.workflow.verifyPublication(displaySource);
        this.store.updateJob(job.id,{result_json:JSON.stringify(publication)});
        displaySource=stripPublication(displaySource);
        if (!publication.skipped && !publication.mediaId && publication.wechatStatus!=='recorded') throw duplicateFailure(2,publication.wechatError || '公众号草稿未创建');
      }
      if (job) this.store.updateJob(job.id,{status:'complete',error:'',next_retry:0});
      this.lastFailed.delete(userId);

      let body: string;
      if (displaySource.trim()) {
        body = displaySource.length > 600
          ? displaySource.slice(0, 600) + `\n…(共${displaySource.length}字)`
          : displaySource;
      } else {
        body = '（任务完成）';
      }

      if (job) await this.reportPublication(job.id,userId,plan.publish ? publicationReply(!!this.store.job(job.id)?.kb_confirmed,publication) : toolLine + body + kbLine);
      else await this.reply(userId, toolLine + body + kbLine);
    } catch (err: any) {
      console.error('[router] error:', err.message);
      if (job && this.store.job(job.id)?.status==='complete') {
        console.error('[router] 任务已核验完成，但结果回复投递失败；保留完成状态');
        return;
      }
      this.lastFailed.set(userId, prompt);
      const blocked = err instanceof WorkflowBlockedError || job?.next_retry===-1;
      if (job) this.store.updateJob(job.id,{status:aborter.signal.aborted ? 'cancelled' : blocked ? 'blocked' : 'failed',error:String(err.message).slice(0,2000),
        next_retry:Date.now()+(/limit|quota|credit|authenticate|401/i.test(err.message) ? 60*60_000 : 5*60_000)});
      if (aborter.signal.aborted) { await this.reply(userId,'🛑 任务已停止，原始素材和已完成记录已保留');return; }
      if (job && plan.publish) {
        const saved=this.store.job(job.id)!;
        const proof=saved.result_json ? JSON.parse(saved.result_json) : undefined;
        await this.reportPublication(job.id,userId,publicationReply(!!saved.kb_confirmed,proof)+'\n原因：'+err.message);
        return;
      }
      if (blocked) {
        await this.reply(userId, `⏸️ ${err.message}\n${job && this.store.job(job.id)?.kb_confirmed ? '✅ 原始素材已入 KB，发布任务已保留。' : '原始素材和发布任务已保留。'}`);
        return;
      }

      if (/usage.?limit|weekly.?limit|rate.?limit|quota|credit|429/i.test(err.message)) {
        const other = prefs.provider === 'codex' ? 'claude' : 'codex';
        await this.reply(userId, `❌ ${agentLabel(prefs.provider)} 额度或调用限制：${err.message.slice(0,500)}\n可发 /backend ${other} 切换后端，再重新说明任务。`);
        return;
      }
      if (prefs.provider === 'codex' && /unauthorized|authentication|not logged in|token.*expired|401/i.test(err.message)) {
        await this.reply(userId, '❌ Codex 登录失效，请在运行机器人的 Mac 用户下执行 codex login，再发 /retry。');
        return;
      }
      if (prefs.provider === 'claude' && isClaudeAuthError(err.message)) {
        // 机器人(launchd)优先读钥匙串里的 Claude 凭证；那条一旦坏掉(比如被写成空 token)
        // 就不会再退回读终端用的 ~/.claude/.credentials.json，终端重新登录也没用。
        await this.reply(userId,
          '❌ 机器人的 Claude 凭证失效（终端里重新登录传不到机器人这边）。\n' +
          '修复：在 Mac mini 上删掉钥匙串里的 "Claude Code-credentials" 条目，机器人会自动改用终端那份有效凭证。');
        return;
      }

      await this.reply(userId, `❌ 出错了：${err.message}\n💡 发 /retry 可重试`);
    } finally {
      this.running.delete(userId);
      this.aborts.delete(userId);
      this.taskModels.delete(userId);
      // Fire queued turn if any (setImmediate so finally completes first).
      // Guard the async call so a throw inside runQueued can't become an
      // unhandled rejection that crashes the daemon.
      if (this.queued.has(userId) || this.store.failedJobs(userId,true).some(job=>job.next_retry===-1)) {
        setImmediate(() => {
          this.retryFailed(userId).then(()=>this.runQueued(userId)).catch(err =>
            console.error('[router] runQueued error:', err?.message ?? err));
        });
      }
    }
  }

  private async reply(userId: string, text: string) {
    const ctxToken = this.contextTokens.get(userId) || this.store.replyContext(userId);
    if (!ctxToken) { console.error('[router] reply pending: no message context'); return; }
    await this.sender.send(userId, ctxToken, text);
    this.store.rememberReply(userId,this.wsm.currentName(userId),this.store.preferences(userId).provider,text);
  }
  private async reportPublication(jobId:string,userId:string,text:string) {
    this.store.queueReply(jobId,userId,text);
    await this.flushReplies(userId);
  }
  private async flushReplies(userId:string) {
    const token=this.contextTokens.get(userId) || this.store.replyContext(userId);
    if (!token) return;
    for (const reply of this.store.pendingReplies(userId)) {
      try {
        await this.sender.send(userId,token,reply.text);this.store.replySent(reply.job_id);
        const job=this.store.job(reply.job_id);
        if(job)this.store.rememberReply(userId,job.workspace,job.provider,reply.text);
      }
      catch {console.error('[router] publication reply delivery failed; saved for next message');break;}
    }
  }
}

function isClaudeAuthError(message: string): boolean {
  return /Failed to authenticate|OAuth session expired/i.test(message);
}

function formatAgo(ms: number): string {
  const s = Math.floor(ms / 1000), m = Math.floor(s / 60);
  const h = Math.floor(m / 60),   d = Math.floor(h / 24);
  if (d) return `${d}天`; if (h) return `${h}小时`;
  if (m) return `${m}分钟`; return `${s}秒`;
}
