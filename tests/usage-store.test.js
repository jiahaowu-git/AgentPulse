/**
 * 归档存储的单元测试：取大合并、求和汇总、裁剪、损坏降级。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UsageStore } from '../server/usage-store.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentpulse-test-'));
}

/** 构造一条按日明细。 */
function dayRow(day, usage, tool = 'claude-code', model = 'claude-sonnet-4-5') {
  return {
    day,
    usage,
    byTool: new Map([[tool, usage]]),
    byModel: new Map([[tool, new Map([[model, usage]])]]),
  };
}

test('merge 逐字段取大：活数据变小不会抹掉历史', () => {
  const dir = tempDir();
  const store = new UsageStore({ dataDir: dir });
  store.merge([dayRow('2026-01-01', { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, calls: 1 })]);
  // 源日志被清理，活数据只剩 10
  store.merge([dayRow('2026-01-01', { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, calls: 1 })]);
  const agg = store.aggregate();
  assert.equal(agg.totals.input, 100);
  assert.equal(agg.totals.output, 50);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('aggregate 跨天求和不被取大污染', () => {
  const dir = tempDir();
  const store = new UsageStore({ dataDir: dir });
  store.merge([
    dayRow('2026-01-01', { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }),
    dayRow('2026-01-02', { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }),
  ]);
  const agg = store.aggregate();
  assert.equal(agg.totals.input, 200, '两天各 100，合计应为 200');
  assert.equal(agg.days.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('prune 丢弃超出窗口的旧日期', () => {
  const dir = tempDir();
  const store = new UsageStore({ dataDir: dir });
  store.merge([
    dayRow('2020-01-01', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }),
    dayRow('2026-01-01', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }),
  ]);
  const dropped = store.prune(new Date('2026-06-01T00:00:00').getTime());
  assert.equal(dropped, 1);
  assert.equal(store.days.size, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('损坏文件降级为空归档，不抛异常', () => {
  const dir = tempDir();
  const archiveDir = path.join(dir, 'ai-agent-board');
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, 'usage-archive.json'), '{ 这不是 JSON', 'utf8');
  const store = new UsageStore({ dataDir: dir });
  assert.equal(store.load(), false);
  assert.equal(store.days.size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Codex 检查点可持久化并跨实例恢复', () => {
  const dir = tempDir();
  const first = new UsageStore({ dataDir: dir });
  first.setCodexTokens('thread-1', 12345);
  assert.equal(first.save(), true);

  const second = new UsageStore({ dataDir: dir });
  second.load();
  assert.equal(second.getCodexTokens('thread-1'), 12345);
  // 不允许写更小的值（避免回退）
  second.setCodexTokens('thread-1', 100);
  assert.equal(second.getCodexTokens('thread-1'), 12345);
  fs.rmSync(dir, { recursive: true, force: true });
});
