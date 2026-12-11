/**
 * CodeBuddy 会话文件解析（ACP / Agent Client Protocol 风格）。
 *
 * 与 Claude Code 的 JSONL 不同，CodeBuddy 每行是一条带 `type` 的事件：
 *   message                → 用户 / 助手消息，content 为 [{type:"input_text"|"output_text", text}]
 *   reasoning              → 思考内容（rawContent）
 *   function_call          → 工具调用（name / arguments）
 *   function_call_result   → 工具返回
 *   ai-title               → 自动生成的会话标题
 *   session-meta           → 会话元信息
 *   context-usage          → 上下文用量
 *
 * 时间戳是 epoch 毫秒（不是 ISO 字符串）。
 *
 * 大文件策略：超过 FULL_READ_LIMIT 时只读首尾片段，消息条数用流式扫描统计，
 * 保证长会话不会因为体积被直接从看板丢掉。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';

const FULL_READ_LIMIT = 8 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 128 * 1024;

/** 以文件路径为键，值为 { mtimeMs, size, result }。 */
const cache = new Map();

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') parts.push(block);
    else if (typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function textFromReasoning(record) {
  const raw = record.rawContent ?? record.content;
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts = [];
  for (const block of raw) {
    if (!block) continue;
    if (typeof block === 'string') parts.push(block);
    else if (typeof block.text === 'string') parts.push(block.text);
    else if (typeof block.content === 'string') parts.push(block.content);
  }
  return parts.join('\n');
}

/** 去掉注入式上下文块，它们不是用户真正说的话。 */
function isInjectedContext(text) {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<system-reminder') ||
    trimmed.startsWith('<command-message') ||
    trimmed.startsWith('<local-command')
  );
}

/**
 * 解析 CodeBuddy 会话文件。
 * @returns {{title: string, cwd: string, messageCount: number, lastAction: string, lastAt: number|null, model: string, messages: Array}}
 */
export async function parseCodeBuddySession(file, stat) {
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  let result;
  if (stat.size <= FULL_READ_LIMIT) {
    result = await parseWhole(file);
  } else {
    result = await parseBySegments(file, stat);
  }

  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  if (cache.size > 300) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return result;
}

/** 一段行的累积状态。 */
function newState() {
  return {
    title: '',
    cwd: '',
    model: '',
    messageCount: 0,
    lastAction: '',
    lastAt: null,
    messages: [],
    pendingTools: [],
    pendingThinking: [],
  };
}

/** 逐行喂入状态机。headOnly=true 时不关心"最后一条动作"。 */
function consume(lines, state) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const at = typeof record.timestamp === 'number' ? record.timestamp : null;
    if (at) state.lastAt = at;
    if (record.cwd && !state.cwd) state.cwd = record.cwd;
    if (record.providerData?.model && !state.model) state.model = record.providerData.model;

    switch (record.type) {
      case 'ai-title':
        if (!state.title && typeof record.aiTitle === 'string') state.title = record.aiTitle;
        break;

      case 'reasoning': {
        const text = textFromReasoning(record);
        if (text.trim()) state.pendingThinking.push(text.trim());
        break;
      }

      case 'function_call': {
        if (record.name) state.pendingTools.push(record.name);
        const reason = record.providerData?.reasoning;
        if (typeof reason === 'string' && reason.trim()) {
          state.pendingThinking.push(reason.trim());
        }
        break;
      }

      case 'function_call_result':
        break;

      case 'message': {
        const text = textFromContent(record.content);
        const role = record.role === 'assistant' ? 'assistant' : 'user';
        state.messageCount += 1;

        if (role === 'user' && !state.title) {
          const candidate = text.trim();
          if (candidate && !isInjectedContext(candidate)) {
            state.title = candidate.replace(/\s+/g, ' ').slice(0, 140);
          }
        }

        const tools = state.pendingTools;
        const thinking = state.pendingThinking.join('\n\n');
        state.pendingTools = [];
        state.pendingThinking = [];

        if (role === 'user' && isInjectedContext(text)) break;

        if (text.trim() || tools.length) {
          state.messages.push({ role, at, text: text.trim(), tools, thinking });
        }
        if (tools.length) {
          state.lastAction = `调用 ${tools.slice(-3).join('、')}`;
        } else if (text.trim()) {
          state.lastAction = text.trim().replace(/\s+/g, ' ').slice(0, 140);
        }
        break;
      }

      default:
        break;
    }
  }
  return state;
}

async function parseWhole(file) {
  const raw = await fsp.readFile(file, 'utf8');
  const state = consume(raw.split('\n'), newState());
  return {
    title: state.title.replace(/\s+/g, ' ').slice(0, 140),
    cwd: state.cwd,
    messageCount: state.messageCount,
    lastAction: state.lastAction,
    lastAt: state.lastAt,
    model: state.model,
    messages: state.messages.slice(-150),
  };
}

async function readSlice(file, start, length) {
  const buffer = Buffer.alloc(length);
  const handle = await fsp.open(file, 'r');
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** 大文件：首段取标题/工作区/模型，尾段取最近动作与消息。 */
async function parseBySegments(file, stat) {
  const headText = await readSlice(file, 0, Math.min(HEAD_BYTES, stat.size));
  const headLines = headText.split('\n');
  // 首段最后一行多半被截断，丢弃
  headLines.pop();
  const head = consume(headLines, newState());

  const tailStart = Math.max(0, stat.size - TAIL_BYTES);
  const tailText = await readSlice(file, tailStart, stat.size - tailStart);
  const tailLines = tailText.split('\n');
  // 从中间截起时，第一行通常不完整
  if (tailStart > 0) tailLines.shift();
  const tail = consume(tailLines, newState());

  const fullCount = await countMessageEvents(file);

  return {
    title: head.title.replace(/\s+/g, ' ').slice(0, 140),
    cwd: head.cwd || tail.cwd,
    messageCount: Number.isFinite(fullCount) ? fullCount : head.messageCount + tail.messageCount,
    lastAction: tail.lastAction || head.lastAction,
    lastAt: tail.lastAt ?? head.lastAt,
    model: head.model || tail.model,
    messages: [...head.messages, ...tail.messages].slice(-150),
  };
}

/** 流式统计 message 事件条数（不保留对象，内存恒定）。 */
function countMessageEvents(file) {
  return new Promise((resolve) => {
    let count = 0;
    let buffer = '';
    let failed = false;
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 256 * 1024 });

    const flushLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{') return;
      // 先做廉价字符串判断，避免为每条非消息行付 JSON.parse 的成本
      if (!trimmed.includes('"message"')) return;
      try {
        if (JSON.parse(trimmed).type === 'message') count += 1;
      } catch {
        /* 坏行跳过 */
      }
    };

    stream.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        flushLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    });
    stream.on('error', () => {
      failed = true;
      resolve(null);
    });
    stream.on('end', () => {
      if (failed) return;
      flushLine(buffer);
      resolve(count);
    });
  });
}

export function clearCodeBuddyCache() {
  cache.clear();
}
