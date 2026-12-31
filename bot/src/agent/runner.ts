import { CONFIG, AgentProvider } from '../config';
import { runClaude } from '../claude/runner';
import { runCodex } from '../codex/runner';

export interface RunOptions {
  sessionId: string | null;
  cwd: string;
  extraDirs?: string[];
  signal?: AbortSignal;
  provider?: AgentProvider;
  codexModel?: string;
  codexReasoningEffort?: string;
  intentOnly?: boolean;
}

export interface RunEvent {
  type: 'session_id' | 'text' | 'tool' | 'result' | 'error';
  text?: string;
  toolName?: string;
  toolInput?: string;
  sessionId?: string;
  costUsd?: number;
}

export function agentLabel(provider: AgentProvider) {
  return provider === 'codex' ? 'Codex' : 'Claude Code';
}
export const AGENT_LABEL = agentLabel(CONFIG.AGENT_PROVIDER);

// Codex 订阅额度用完（或被限流）时的报错特征
export function isCodexQuotaError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /usage limit|hit your .{0,40}limit|rate.?limit|quota|insufficient_quota|\b429\b/i.test(msg);
}

export async function runAgent(prompt: string, opts: RunOptions, onEvent: (ev: RunEvent) => void) {
  if ((opts.provider ?? CONFIG.AGENT_PROVIDER) !== 'codex') return runClaude(prompt, opts, onEvent);
  // 只有 Codex 还没动过任何工具就因额度失败时才自动改用 Claude 重跑；
  // 做到一半才失败的不重跑（可能已经部署/发稿，重跑会重复），仍由 router 提示手动 /backend claude。
  let usedTool = false;
  try {
    return await runCodex(prompt, opts, ev => { if (ev.type === 'tool') usedTool = true; onEvent(ev); });
  } catch (err) {
    if (opts.signal?.aborted || usedTool || !CONFIG.CODEX_QUOTA_FALLBACK || !isCodexQuotaError(err)) throw err;
    console.error(`[agent] Codex quota exhausted; falling back to Claude ${CONFIG.CLAUDE_MODEL}`);
    onEvent({ type: 'text', text: `⚠️ Codex 额度已用完，本次改用 Claude（${CONFIG.CLAUDE_MODEL}）重新执行。` });
    // Claude 的会话号不能当 Codex 线程续接：不把它交给调用方，返回原来的 Codex 会话号
    await runClaude(prompt, { ...opts, sessionId: null }, ev => {
      if (ev.type === 'session_id') return;
      onEvent(ev.type === 'result' ? { ...ev, sessionId: undefined } : ev);
    });
    return opts.sessionId ?? '';
  }
}
