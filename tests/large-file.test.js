/**
 * 超大会话文件测试（P0-2 验收）。
 *
 * 构造超过阈值（Claude 6MB / CodeBuddy 8MB）的 JSONL，
 * 验证不会被丢弃、消息条数不失真、标题与最近动作仍可读。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseSessionFile, clearCache } from '../server/collectors/claude-style.js';
import { parseCodeBuddySession, clearCodeBuddyCache } from '../server/collectors/codebuddy-style.js';

const MB = 1024 * 1024;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentpulse-big-'));
}

test('Claude Code：>6MB 会话仍能解析，且消息数准确', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'big.jsonl');
  const records = [];
  // 先写一条 summary 作为标题
  records.push(JSON.stringify({ type: 'summary', summary: '超大会话标题' }));
  const target = 6.4 * MB;
  let size = records[0].length + 1;
  let n = 0;
  // 每条消息带约 1KB 填充，凑出 >6MB
  const filler = 'x'.repeat(1000);
  while (size < target) {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, n % 60)).toISOString(),
      cwd: 'E:\\demo',
      message: {
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: 'text', text: filler }],
      },
    });
    records.push(line);
    size += Buffer.byteLength(line) + 1;
    n += 1;
  }
  fs.writeFileSync(file, records.join('\n') + '\n', 'utf8');
  const stat = fs.statSync(file);
  assert.ok(stat.size > 6 * MB, `文件应 >6MB，实际 ${(stat.size / MB).toFixed(1)}MB`);

  clearCache();
  const parsed = await parseSessionFile(file, stat);
  assert.equal(parsed.title, '超大会话标题');
  assert.equal(parsed.messageCount, n, `应精确统计到 ${n} 条，实际 ${parsed.messageCount}`);
  assert.ok(parsed.messages.length > 0, '应能取到最近消息');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CodeBuddy：>8MB 会话不再返回空对象', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'big.jsonl');
  const lines = [];
  const filler = 'y'.repeat(900);
  // 标题在首段
  lines.push(JSON.stringify({ type: 'ai-title', aiTitle: 'CodeBuddy 超大会话', timestamp: Date.UTC(2026, 0, 1) }));
  let size = Buffer.byteLength(lines[0]) + 1;
  let n = 0;
  const target = 8.4 * MB;
  while (size < target) {
    const line = JSON.stringify({
      type: 'message',
      role: n % 2 === 0 ? 'user' : 'assistant',
      timestamp: Date.UTC(2026, 0, 1) + n * 1000,
      cwd: 'E:\\demo',
      content: [{ type: 'input_text', text: `${filler}-${n}` }],
      providerData: { model: 'glm-5.4' },
    });
    lines.push(line);
    size += Buffer.byteLength(line) + 1;
    n += 1;
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  const stat = fs.statSync(file);
  assert.ok(stat.size > 8 * MB, `文件应 >8MB，实际 ${(stat.size / MB).toFixed(1)}MB`);

  clearCodeBuddyCache();
  const parsed = await parseCodeBuddySession(file, stat);
  assert.equal(parsed.title, 'CodeBuddy 超大会话');
  assert.equal(parsed.model, 'glm-5.4');
  assert.equal(parsed.messageCount, n, `应精确统计到 ${n} 条，实际 ${parsed.messageCount}`);
  assert.ok(parsed.messages.length > 0, '应能取到首尾消息');
  fs.rmSync(dir, { recursive: true, force: true });
});
