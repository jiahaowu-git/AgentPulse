/**
 * Claude Code 家族（Claude Code / CodeBuddy CLI）会话文件解析。
 *
 * 状态文件：`~/.claude/projects/<路径编码>/<sessionId>.jsonl`
 * 每行一条 JSON 记录，常见 type：mode / user / assistant / summary / cost-state。
 *
 * 文件可能很大（单会话 1MB+），因此只取首尾片段解析，
 * 并按 (mtime, size) 缓存结果，避免每次轮询重复读盘。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 96 * 1024;

const cache = new Map();

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function extractToolNames(content) {
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const block of content) {
    if (block?.type === 'tool_use' && block.name) names.push(block.name);
    else if (block?.type === 'tool_result') names.push('tool_result');
  }
  return names;
}

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 读取文件首片段并逐行解析。 */
async function readHead(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead).split('\n');
  } finally {
    await handle.close();
  }
}

/** 读取文件尾片段并逐行解析（丢弃可能被截断的首行）。 */
async function readTail(file, size) {
  const handle = await fsp.open(file, 'r');
  try {
    const length = Math.min(TAIL_BYTES, size);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, size - length));
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (lines.length > 1) lines.shift(); // 丢弃可能被截断的行
    return lines;
  } finally {
    await handle.close();
  }
}

/**
 * 消息正文只清理命令包装标签（<command-message> / <local-command>），
 * 其余内容原样保留，避免破坏代码片段。
 */
function cleanBody(text) {
  if (typeof text !== 'string') return '';
  if (!/<(command-message|command-name|command-args|local-command)/i.test(text)) return text;
  return text
    .replace(/<(command-message|command-args|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(command-name|local-command)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function recordToMessage(record) {
  if (!record || (record.type !== 'user' && record.type !== 'assistant')) return null;
  const message = record.message ?? {};
  const content = message.content ?? record.content ?? '';
  return {
    role: record.type === 'user' ? 'user' : 'assistant',
    at: record.timestamp ? Date.parse(record.timestamp) : null,
    text: cleanBody(extractText(content)),
    tools: extractToolNames(message.content),
    cwd: record.cwd ?? null,
  };
}

/**
 * 清洗会话标题：
 *   - 去掉 <command-message>…</command-message> 之类的原始标签
 *   - 斜杠命令优先取命令名
 *   - 压缩空白并截断
 */
export function cleanTitle(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  let text = raw;

  const commandName = text.match(/<command-name>([\s\S]*?)<\/command-name>/i);
  if (commandName) {
    const name = commandName[1].trim();
    if (name) return name.replace(/^\//, '').slice(0, 120);
  }

  // 去掉所有 XML/HTML 风格标签
  text = text.replace(/<[^>]{0,200}>/g, ' ');
  // 去掉斜杠命令前缀的路径化写法
  text = text.replace(/^\/[a-z0-9_-]+(?:\s+|$)/i, (match) => match.trim() + ' ');
  text = text.replace(/\s+/g, ' ').trim();

  if (!text) return fallback;
  return text.slice(0, 140);
}


/** 小文件直接整读，保证消息计数与"最后一条"都准确。 */
const FULL_READ_LIMIT = 6 * 1024 * 1024;

/**
 * 解析一个会话文件。
 * @returns {{title: string, cwd: string, messageCount: number, lastAction: string, lastRole: string, lastAt: number|null, messages: Array}}
 */
export async function parseSessionFile(file, stat) {
  // 以**文件路径**为缓存键：同一活跃文件反复追加时不会堆出无数条缓存。
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  let result;

  if (stat.size <= FULL_READ_LIMIT) {
    result = await parseWholeFile(file);
  } else {
    result = await parseBySegments(file, stat);
  }

  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  // 缓存只保留最近 500 个文件，避免长期运行内存膨胀。
  if (cache.size > 500) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return result;
}

/**
 * 流式统计消息条数（大文件专用）。
 *
 * 只按行切分并解析 type，不保留消息对象，因此 100MB 级别的文件也不会撑爆内存。
 * 缓存命中时不会走到这里。
 */
async function countMessageLines(file) {
  return new Promise((resolve) => {
    let count = 0;
    let buffer = '';
    let failed = false;
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line && line[0] === '{') {
          try {
            if (recordToMessage(JSON.parse(line))) count += 1;
          } catch {
            /* 坏行跳过 */
          }
        }
        index = buffer.indexOf('\n');
      }
    });
    stream.on('error', () => {
      failed = true;
      resolve(null);
    });
    stream.on('end', () => {
      if (failed) return;
      const tail = buffer.trim();
      if (tail && tail[0] === '{') {
        try {
          if (recordToMessage(JSON.parse(tail))) count += 1;
        } catch {
          /* 坏行跳过 */
        }
      }
      resolve(count);
    });
  });
}

async function parseWholeFile(file) {
  const raw = await fsp.readFile(file, 'utf8');
  const lines = raw.split('\n');

  let title = '';
  let cwd = '';
  let messageCount = 0;
  let lastRole = '';
  let lastAction = '';
  let lastAt = null;
  const messages = [];

  for (const line of lines) {
    const record = parseLine(line);
    if (!record) continue;
    if (record.type === 'summary' && !title && typeof record.summary === 'string') {
      title = record.summary;
    }
    const message = recordToMessage(record);
    if (!message) continue;
    messageCount += 1;
    if (!cwd && message.cwd) cwd = message.cwd;
    if (!title && message.role === 'user' && message.text.trim()) {
      title = message.text.trim();
    }
    lastRole = message.role;
    if (message.at) lastAt = message.at;
    const toolNames = message.tools.filter((name) => name !== 'tool_result');
    if (toolNames.length) {
      lastAction = `调用 ${toolNames.slice(-3).join('、')}`;
    } else if (message.text.trim()) {
      lastAction = message.text.trim().replace(/\s+/g, ' ').slice(0, 140);
    }
    messages.push(message);
  }

  return {
    title: cleanTitle(title),
    cwd,
    messageCount,
    lastAction,
    lastRole,
    lastAt,
    messages: messages.slice(-150),
  };
}

async function parseBySegments(file, stat) {
  const headLines = await readHead(file);
  let title = '';
  let cwd = '';
  let messageCount = 0;
  const headMessages = [];

  for (const line of headLines) {
    const record = parseLine(line);
    if (!record) continue;
    if (record.type === 'summary' && !title && typeof record.summary === 'string') {
      title = record.summary;
    }
    const message = recordToMessage(record);
    if (!message) continue;
    messageCount += 1;
    if (!cwd && message.cwd) cwd = message.cwd;
    if (!title && message.role === 'user' && message.text.trim()) {
      title = message.text.trim();
    }
    headMessages.push(message);
  }

  const tailLines = await readTail(file, stat.size);
  let lastRole = '';
  let lastAction = '';
  let lastAt = null;
  const tailMessages = [];
  for (const line of tailLines) {
    const record = parseLine(line);
    if (!record) continue;
    const message = recordToMessage(record);
    if (!message) continue;
    tailMessages.push(message);
    lastRole = message.role;
    if (message.at) lastAt = message.at;
    const toolNames = message.tools.filter((name) => name !== 'tool_result');
    if (toolNames.length) {
      lastAction = `调用 ${toolNames.slice(-3).join('、')}`;
    } else if (message.text.trim()) {
      lastAction = message.text.trim().replace(/\s+/g, ' ').slice(0, 140);
    }
  }

  /*
   * 大文件的 messageCount 不能只用首段条数——那会把 5000 条的会话显示成几十条。
   * 这里流式数一遍完整文件；读失败则退回首段条数（宁少不假）。
   */
  const fullCount = await countMessageLines(file);

  return {
    title: cleanTitle(title),
    cwd,
    messageCount: Number.isFinite(fullCount) ? fullCount : messageCount,
    lastAction,
    lastRole,
    lastAt,
    messages: [...headMessages, ...tailMessages].slice(-150),
  };
}

/** 递归列出目录下的 *.jsonl 会话文件。 */
export async function listJsonlSessions(root, maxDepth = 3) {
  const results = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fsp.stat(full);
          results.push({ file: full, stat });
        } catch {
          /* 文件可能刚被删除 */
        }
      }
    }
  }
  try {
    await fsp.access(root);
  } catch {
    return results;
  }
  await walk(root, 0);
  return results;
}

/** 同步清理缓存（测试用）。 */
export function clearCache() {
  cache.clear();
}

export { fs };
