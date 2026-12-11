/**
 * AgentPulse服务。
 *
 *   GET  /                          看板页面
 *   GET  /api/state                 当前快照（全部工具的活动）
 *   GET  /api/usage                 Token / 成本用量统计
 *   GET  /api/stream                SSE 实时推送，状态变化即下发
 *   GET  /api/messages/:tool/:id    单条活动的消息明细
 *   POST /api/jump                  唤起并聚焦 MiniMax Code 桌面端
 *   POST /api/workspace             在文件管理器中打开工作区
 *   GET  /api/health                存活探针
 */
import http from 'node:http';
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ActivityHub } from './collectors/index.js';
import { UsageCollector } from './collectors/usage.js';
import { SystemMonitor } from './system.js';
import { focusDesktopApp, isProtocolRegistered, openWorkspace, PROTOCOL } from './jump.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

function parseArgs(argv) {
  const fail = (message) => {
    console.error(`[server] 参数错误：${message}`);
    process.exit(1);
  };
  const valueOf = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) fail(`${name} 缺少取值`);
    return value;
  };

  const options = {
    port: Number(process.env.PORT) || 5178,
    host: process.env.HOST || '127.0.0.1',
    dataDir: process.env.MAVIS_DATA_DIR || undefined,
    pollMs: 1200,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      const port = Number(valueOf(i, arg));
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口需在 1–65535：${port}`);
      options.port = port;
      i += 1;
    } else if (arg === '--host' || arg === '-h') {
      options.host = valueOf(i, arg);
      i += 1;
    } else if (arg === '--data-dir' || arg === '-d') {
      options.dataDir = path.resolve(valueOf(i, arg));
      i += 1;
    } else if (arg === '--poll') {
      const poll = Number(valueOf(i, arg));
      options.pollMs = Math.max(300, Number.isFinite(poll) ? poll : 1200);
      i += 1;
    }
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    options.port = 5178;
  }
  return options;
}

/** 是否只监听本机回环地址。非回环时写操作会被限制。 */
function isLoopbackHost(host) {
  const name = String(host || '').toLowerCase();
  return name === '127.0.0.1' || name === '::1' || name === 'localhost';
}

const options = parseArgs(process.argv.slice(2));
const hub = new ActivityHub({ dataDir: options.dataDir });
const usage = new UsageCollector({ dataDir: options.dataDir });
const system = new SystemMonitor();

// 启动即预热：进程扫描的 PowerShell 冷启动约 2.6 秒，
// 放在这里并行跑，首次请求就不必等它。
hub.warmup();

// 用量统计独立缓存：内部是增量解析，轮询很便宜，但仍限流避免频繁读盘。
let usageCache = null;
let usageCacheAt = 0;
let usageInflight = null;
const USAGE_TTL = 4000;

async function getUsage(force = false) {
  const now = Date.now();
  if (!force && usageCache && now - usageCacheAt < USAGE_TTL) return usageCache;
  // 并发合并：主窗口与悬浮窗同时请求时只跑一次采集，避免重复推进 JSONL offset。
  if (!usageInflight) {
    usageInflight = usage
      .collect(now)
      .then((result) => {
        usageCache = result;
        usageCacheAt = Date.now();
        return result;
      })
      .finally(() => {
        usageInflight = null;
      });
  }
  return usageInflight;
}

// 系统状态缓存：netstat 每次约 70ms，主窗口与悬浮窗会同时请求，短缓存避免重复采样。
let systemCache = null;
let systemCacheAt = 0;
let systemInflight = null;
const SYSTEM_TTL = 800;

async function getSystem() {
  const now = Date.now();
  if (systemCache && now - systemCacheAt < SYSTEM_TTL) return systemCache;
  if (!systemInflight) {
    systemInflight = system
      .sample()
      .then((result) => {
        systemCache = result;
        systemCacheAt = Date.now();
        return result;
      })
      .finally(() => {
        systemInflight = null;
      });
  }
  return systemInflight;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(req, res, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad Request');
    return;
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative);
  // 用 path.relative 判断越界：startsWith 会把 public-evil 这类前缀当成合法目录。
  const rel = path.relative(PUBLIC_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
    return;
  }

  let info;
  try {
    info = await fsp.stat(target);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
    return;
  }
  if (!info.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
    return;
  }

  const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'Content-Length': info.size,
  });
  createReadStream(target).pipe(res);
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('请求体过大');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // 静默返回 {} 会掩盖客户端 bug，这里明确报 400。
    const error = new Error('请求体不是合法 JSON');
    error.statusCode = 400;
    throw error;
  }
}

/**
 * 写操作（唤起桌面端 / 打开目录）的同源校验。
 *
 * 任意网页都能向 127.0.0.1 发 POST，若不校验 Origin，
 * 恶意页面可以借浏览器触发本机程序。
 */
function checkWriteAllowed(req) {
  if (!isLoopbackHost(options.host)) {
    return { ok: false, status: 403, error: '服务未监听回环地址，写操作已禁用' };
  }
  const origin = req.headers.origin;
  if (!origin) return { ok: true }; // 本机 CLI / 桌面端 IPC 不带 Origin
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname;
    if (isLoopbackHost(host)) return { ok: true };
  } catch {
    /* 解析失败按不允许处理 */
  }
  return { ok: false, status: 403, error: '跨站请求被拒绝' };
}

/* ---------------------------------- SSE ---------------------------------- */

const clients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.res.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

function handleStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const client = { res };
  clients.add(client);

  hub
    .collect()
    .then((snapshot) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
    })
    .catch((error) => {
      console.error('[server] 首帧推送失败:', error.message);
    });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 连接已断开，由 close 事件清理 */
    }
  }, 15000);

  // 注意：必须监听 res 的 'close'。无 body 的 GET 请求会立刻触发 req 的 'close'，
  // 用 req.on('close') 会导致客户端刚注册就被移除，只剩下首帧。
  res.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client);
  });
}

/* ------------------------------ 轮询与广播 ------------------------------ */

let lastSignature = '';
/** 防重入：上一轮采集还没返回时跳过本轮，避免慢盘时请求堆积。 */
let ticking = false;

function tick() {
  if (ticking) return;
  ticking = true;
  hub
    .collect()
    .then((snapshot) => {
      const signature = JSON.stringify(snapshot, (key, value) =>
        key === 'generatedAt' ? undefined : value,
      );
      if (signature !== lastSignature) {
        lastSignature = signature;
        broadcast('state', snapshot);
      }
    })
    .catch((error) => {
      broadcast('error', { message: error instanceof Error ? error.message : String(error) });
    })
    .finally(() => {
      ticking = false;
    });
}

const timer = setInterval(tick, options.pollMs);
timer.unref?.();

/* --------------------------------- 路由 --------------------------------- */

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  let searchParams = null;
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = url.pathname;
    searchParams = url.searchParams;
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad Request');
    return;
  }

  try {
    if (pathname === '/api/stream') {
      handleStream(req, res);
      return;
    }

    if (pathname === '/api/state') {
      sendJson(res, 200, await hub.collect());
      return;
    }

    if (pathname === '/api/usage') {
      sendJson(res, 200, { ok: true, ...(await getUsage()) });
      return;
    }

    if (pathname === '/api/system') {
      sendJson(res, 200, { ok: true, ...(await getSystem()) });
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        // 桌面端用它确认 5178 上跑的是本应用，而不是别的占用同端口的程序
        app: 'agentpulse',
        uptimeSec: Math.round(process.uptime()),
        clients: clients.size,
        protocol: PROTOCOL,
        protocolRegistered: await isProtocolRegistered(),
      });
      return;
    }

    const messageMatch = pathname.match(/^\/api\/messages\/([^/]+)\/([^/]+)$/);
    if (messageMatch) {
      const toolId = decodeURIComponent(messageMatch[1]);
      const nativeId = decodeURIComponent(messageMatch[2]);
      const limit = Number(searchParams?.get('limit')) || 120;
      const messages = await hub.messages(toolId, nativeId, limit);
      sendJson(res, 200, { ok: true, tool: toolId, id: nativeId, messages });
      return;
    }

    if (pathname === '/api/jump' && req.method === 'POST') {
      const guard = checkWriteAllowed(req);
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error });
        return;
      }
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
      const result = await focusDesktopApp(sessionId);
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (pathname === '/api/workspace' && req.method === 'POST') {
      const guard = checkWriteAllowed(req);
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error });
        return;
      }
      const body = await readJsonBody(req);
      const target = typeof body.path === 'string' ? body.path : '';
      const result = await openWorkspace(target);
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: '未知接口' });
      return;
    }

    serveStatic(req, res, pathname);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) console.error('[server] 请求处理失败:', message);
    if (!res.headersSent) {
      sendJson(res, status, { ok: false, error: message });
    } else {
      res.end();
    }
  }
});

server.listen(options.port, options.host, () => {
  console.log('');
  console.log('  AgentPulse');
  console.log(`  ➜  地址     http://${options.host}:${options.port}`);
  console.log(`  ➜  轮询     ${options.pollMs}ms（进程扫描 2.5s 一次）`);
  console.log('');
});

function shutdown() {
  clearInterval(timer);
  // 退出前把用量归档落盘，避免最后一次变更丢掉。
  try {
    usage.flush();
  } catch {
    /* ignore */
  }
  // 关掉采集层持有的 SQLite 连接与子进程，避免退出时挂住。
  try {
    hub.close?.();
  } catch {
    /* ignore */
  }
  for (const client of clients) {
    try {
      client.res.end();
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref?.();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
