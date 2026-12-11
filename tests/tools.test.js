/**
 * 进程识别测试：确认收紧后的规则既不漏判、也不把普通进程误判成 AI 工具。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { matchTool, TOOLS } from '../server/collectors/tools.js';

test('按进程名精确匹配 Claude Code', () => {
  assert.equal(matchTool({ name: 'claude.exe', cmdline: 'claude.exe --resume' }), 'claude-code');
});

test('node 承载的 CLI 通过包路径匹配', () => {
  const cmd = 'node "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"';
  assert.equal(matchTool({ name: 'node.exe', cmdline: cmd }), 'claude-code');
});

test('工作目录里出现关键词不应误判', () => {
  // 普通资源管理器开在名为 trae 的目录里
  const explorer = {
    name: 'explorer.exe',
    cmdline: '"C:\\Windows\\explorer.exe" "D:\\work\\trae-assets"',
  };
  assert.notEqual(matchTool(explorer), 'trae');

  const editor = { name: 'notepad.exe', cmdline: 'notepad.exe D:\\notes\\codebuddy-todo.txt' };
  assert.notEqual(matchTool(editor), 'codebuddy');
});

test('Trae 真实进程仍能命中', () => {
  assert.equal(
    matchTool({ name: 'Trae.exe', cmdline: '"C:\\Program Files\\Trae\\Trae.exe"' }),
    'trae',
  );
});

test('MiniMax Code 精确命中', () => {
  assert.equal(
    matchTool({ name: 'MiniMax Code.exe', cmdline: '"F:\\computer\\AI\\MiniMax Code\\MiniMax Code.exe"' }),
    'minimax-code',
  );
});

test('每个工具的 id 唯一', () => {
  const ids = TOOLS.map((tool) => tool.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('每个工具至少有一种识别方式', () => {
  for (const tool of TOOLS) {
    const hasName = Array.isArray(tool.processNames) && tool.processNames.length > 0;
    const hasPattern = Array.isArray(tool.cmdlinePatterns) && tool.cmdlinePatterns.length > 0;
    assert.ok(hasName || hasPattern, `${tool.id} 既没有进程名也没有命令行特征`);
  }
});

test('所有 cmdlinePatterns 都能被安全执行（无灾难性回溯）', () => {
  const sample = path.join('C:', 'Users', 'me', 'projects', 'demo');
  for (const tool of TOOLS) {
    for (const pattern of tool.cmdlinePatterns || []) {
      assert.doesNotThrow(() => pattern.test(sample), `${tool.id} 的正则执行出错`);
    }
  }
});
