import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCodexQuotaError } from '../src/agent/runner';

test('isCodexQuotaError recognises Codex subscription/limit errors only', () => {
  assert.ok(isCodexQuotaError(new Error("Codex: You've hit your usage limit. Upgrade to Pro or try again at 3:00 PM.")));
  assert.ok(isCodexQuotaError(new Error('Codex: 429 Too Many Requests')));
  assert.ok(isCodexQuotaError(new Error('Codex: rate limit exceeded')));
  assert.ok(isCodexQuotaError(new Error('Codex: insufficient_quota')));
  assert.ok(!isCodexQuotaError(new Error('Codex: exit 1, signal null; no completed turn')));
  assert.ok(!isCodexQuotaError(new Error('ENOENT: codex not found')));
});
