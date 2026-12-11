/**
 * 增量 JSONL 解析器测试：分片、半行拼接、截断重读、并发防重。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { JsonlTail } from '../server/collectors/usage.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpulse-tail-'));
  return { dir, file: path.join(dir, 'session.jsonl') };
}

const line = (n) => JSON.stringify({ type: 'user', n }) + '\n';

test('首次读取返回全部完整行', async () => {
  const { dir, file } = tempFile();
  fs.writeFileSync(file, line(1) + line(2), 'utf8');
  const tail = new JsonlTail();
  const records = await tail.readNew(file, fs.statSync(file).size);
  assert.deepEqual(records.map((r) => r.n), [1, 2]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('增量读取只返回新增内容', async () => {
  const { dir, file } = tempFile();
  fs.writeFileSync(file, line(1), 'utf8');
  const tail = new JsonlTail();
  await tail.readNew(file, fs.statSync(file).size);
  fs.appendFileSync(file, line(2), 'utf8');
  const records = await tail.readNew(file, fs.statSync(file).size);
  assert.deepEqual(records.map((r) => r.n), [2]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('半行留到下次：不完整 JSON 不会被丢弃', async () => {
  const { dir, file } = tempFile();
  const full = line(1);
  // 先写入前一半（没有换行）
  fs.writeFileSync(file, full.slice(0, 10), 'utf8');
  const tail = new JsonlTail();
  let records = await tail.readNew(file, fs.statSync(file).size);
  assert.equal(records.length, 0, '半行不应产生记录');

  // 补全剩余部分
  fs.appendFileSync(file, full.slice(10), 'utf8');
  records = await tail.readNew(file, fs.statSync(file).size);
  assert.deepEqual(records.map((r) => r.n), [1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('文件被截断后从头重读', async () => {
  const { dir, file } = tempFile();
  fs.writeFileSync(file, line(1) + line(2), 'utf8');
  const tail = new JsonlTail();
  await tail.readNew(file, fs.statSync(file).size);
  // 重建成更短的文件
  fs.writeFileSync(file, line(9), 'utf8');
  const records = await tail.readNew(file, fs.statSync(file).size);
  assert.deepEqual(records.map((r) => r.n), [9]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('并发 readNew 不重复读取同一段字节', async () => {
  const { dir, file } = tempFile();
  const content = Array.from({ length: 50 }, (_, i) => line(i)).join('');
  fs.writeFileSync(file, content, 'utf8');
  const size = fs.statSync(file).size;
  const tail = new JsonlTail();
  const [a, b] = await Promise.all([tail.readNew(file, size), tail.readNew(file, size)]);
  // 两次调用共享同一份增量：合并后不应超过文件总行数，且不重复
  const all = [...a, ...b].map((r) => r.n);
  assert.equal(new Set(all).size, all.length, '不应出现重复记录');
  assert.equal(all.length, 50);
  fs.rmSync(dir, { recursive: true, force: true });
});
