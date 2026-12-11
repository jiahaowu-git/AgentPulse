/**
 * Token / 成本用量采集层。
 *
 * 数据来源（全部只读）：
 *   - MiniMax Code：`~/.minimax/v2/sqlite/runtime-state.sqlite` → `local_runtime_token_usage`
 *   - Claude Code：`~/.claude/projects` 下的 `*.jsonl` → `message.usage`
 *   - CodeBuddy   ：`~/.codebuddy/projects` 下的 `*.jsonl` → `providerData.rawUsage` + `context-usage`
 *   - Codex CLI   ：`~/.codex/state_5.sqlite` → `threads.tokens_used`
 *   - Gemini CLI / Antigravity：本机无 token 字段（接口已留好，有则自动接入）
 *
 * 性能：会话文件按 (offset, size) **增量**解析——只读新增的那一段，
 * 因此常驻轮询几乎不产生磁盘 IO。SQLite 侧按自增主键增量拉取。
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openReadonly } from './common.js';
import { COST_BASIS, configurePricing, estimateCost } from './pricing.js';
import { listJsonlSessions } from './claude-style.js';
import { defaultDataDir } from '../runtime-store.js';
// token 计数的三个基础函数与归档层共用同一套实现，避免两边口径漂移
import { UsageStore, addUsage, emptyUsage, totalTokens } from '../usage-store.js';

const HOME = os.homedir();

const CLAUDE_ROOT = path.join(HOME, '.claude', 'projects');
const CODEBUDDY_ROOT = path.join(HOME, '.codebuddy', 'projects');
const CODEX_DB = path.join(HOME, '.codex', 'state_5.sqlite');

const DAY_WINDOW = 400; // 内存里保留最近 400 天的按日明细（归档会落盘到 400 天）
const HOUR_WINDOW = 24 * 14; // 保留最近 14 天的小时粒度
const LATENCY_KEEP = 400;
/** 「天 + 模型」复合键用的分隔符，避免和模型名里的字符冲突。 */
const DAY_SEP = '|';

/* ------------------------------- 基础结构 ------------------------------- */

function newSessionAgg(tool, id, extra = {}) {
  return {
    tool,
    id,
    title: extra.title || '',
    cwd: extra.cwd || '',
    model: extra.model || '',
    usage: emptyUsage(),
    byModel: new Map(),
    byDayModel: new Map(),
    byHour: new Map(),
    latency: [],
    context: null,
    lastAt: 0,
  };
}

function bucket(map, key, usage) {
  let current = map.get(key);
  if (!current) {
    current = emptyUsage();
    map.set(key, current);
  }
  return addUsage(current, usage);
}

function dayKey(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function hourKey(ts) {
  // 用「整点纪元」做键，天然可排序，也能直接换算成时间戳（用于燃烧速率）。
  return Math.floor(ts / 3_600_000);
}

function hourLabel(epochHour) {
  const d = new Date(epochHour * 3_600_000);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hour = String(d.getHours()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}T${hour}`;
}

/** 把一次调用记入会话聚合。 */
function recordEvent(agg, event) {
  const usage = {
    input: event.input || 0,
    output: event.output || 0,
    cacheRead: event.cacheRead || 0,
    cacheWrite: event.cacheWrite || 0,
    reasoning: event.reasoning || 0,
    calls: 1,
  };
  addUsage(agg.usage, usage);

  const model = event.model || '未知模型';
  bucket(agg.byModel, model, usage);
  bucket(agg.byDayModel, `${dayKey(event.ts)}${DAY_SEP}${model}`, usage);
  bucket(agg.byHour, hourKey(event.ts), usage);

  if (!agg.model) agg.model = model;
  if (event.cwd && !agg.cwd) agg.cwd = event.cwd;
  if (event.title && !agg.title) agg.title = event.title;
  if (event.ts > agg.lastAt) agg.lastAt = event.ts;
}

function pruneBuckets(agg, now) {
  // 按「天」而不是按条目数裁剪：复合键前缀 10 位就是 YYYY-MM-DD。
  if (agg.byDayModel.size > DAY_WINDOW) {
    const days = new Set([...agg.byDayModel.keys()].map((key) => key.slice(0, 10)));
    if (days.size > DAY_WINDOW) {
      const sorted = [...days].sort();
      const cutoff = sorted[sorted.length - DAY_WINDOW];
      for (const key of [...agg.byDayModel.keys()]) {
        if (key.slice(0, 10) < cutoff) agg.byDayModel.delete(key);
      }
    }
  }
  if (agg.byHour.size > HOUR_WINDOW) {
    const keys = [...agg.byHour.keys()].sort((a, b) => a - b);
    for (const key of keys.slice(0, keys.length - HOUR_WINDOW)) agg.byHour.delete(key);
  }
  if (agg.latency.length > LATENCY_KEEP) {
    agg.latency = agg.latency.slice(-LATENCY_KEEP);
  }
}

/** 取第一条用户消息的纯文本（用作会话标题兜底）。 */
function firstUserText(record) {
  const content = record?.message?.content ?? record?.content;
  if (typeof content === 'string') return content.trim().replace(/\s+/g, ' ').slice(0, 140);
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string' && block.trim()) return block.trim().replace(/\s+/g, ' ').slice(0, 140);
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      return block.text.trim().replace(/\s+/g, ' ').slice(0, 140);
    }
  }
  return '';
}

/* --------------------------- JSONL 增量解析器 --------------------------- */

/**
 * 只读取文件"上次解析位置之后"的新增内容。
 * 会话文件是追加写的，因此可以安全地增量解析。
 */
export class JsonlTail {
  constructor() {
    this.offset = 0;
    this.pending = '';
    /*
     * 读锁：offset 是在 await 之后才推进的，两个并发 readNew 会读到同一段字节
     * 并把同一批事件记两遍（token 与调用次数直接翻倍）。这里串行化。
     */
    this.reading = null;
  }

  /**
   * @returns {Promise<Array>} 新增的完整 JSON 记录
   */
  async readNew(file, size) {
    const previous = this.reading;
    const task = (async () => {
      if (previous) {
        try {
          await previous;
        } catch {
          /* 前一次失败不影响本次 */
        }
      }
      return this.#read(file, size);
    })();
    this.reading = task;
    try {
      return await task;
    } finally {
      if (this.reading === task) this.reading = null;
    }
  }

  async #read(file, size) {
    if (size < this.offset) {
      // 文件被截断或重建，重头再来。
      this.offset = 0;
      this.pending = '';
    }
    if (size === this.offset) return [];

    const length = size - this.offset;
    const buffer = Buffer.alloc(length);
    const handle = await fsp.open(file, 'r');
    try {
      const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
      const chunk = this.pending + buffer.toString('utf8', 0, bytesRead);
      this.offset += bytesRead;
      const lines = chunk.split('\n');
      this.pending = lines.pop() ?? ''; // 最后一段可能是半行，留到下次
      const records = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') continue;
        try {
          records.push(JSON.parse(trimmed));
        } catch {
          /* 跳过坏行 */
        }
      }
      return records;
    } finally {
      await handle.close();
    }
  }
}

/* ------------------------------ 采集器实现 ------------------------------ */

export class UsageCollector {
  /** 采集互斥锁：并发调用共享同一次采集结果。 */
  #inflight = null;

  constructor({ dataDir } = {}) {
    this.dataDir = dataDir || defaultDataDir();
    // 定价覆盖文件跟随数据目录，与归档保持同一个根
    configurePricing(this.dataDir);
    this.fileState = new Map(); // file -> { tail, agg }
    this.minimaxState = {
      lastId: 0,
      lastMessageId: 0,
      modelByTurn: new Map(),
      sessions: new Map(),
    };
    this.codexState = { sessions: new Map() };
    this.lastCollectedAt = 0;
    // 按日归档：源日志被清理后，历史依旧可读。
    this.store = new UsageStore({ dataDir: this.dataDir });
    this.store.load();
  }

  /** 把归档落盘（进程退出前调用，确保最后一次变更不丢）。 */
  flush() {
    if (!this.store.dirty) return false;
    return this.store.save();
  }

  /* ---------------------------- MiniMax ---------------------------- */

  #collectMinimax(now) {
    const { sessions, lastId } = this.minimaxState;
    const dbPath = path.join(this.dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
    const db = openReadonly(dbPath);
    if (!db) return;

    try {
      // ---- 1) 助手消息行：补充模型名、上下文窗口占用与延迟 ----
      const messageRows = db
        .prepare(
          `SELECT id, session_id, turn_id, created_at_ms, data_json
             FROM local_runtime_message_rows
            WHERE role = 'assistant' AND id > ?
            ORDER BY id ASC`,
        )
        .all(this.minimaxState.lastMessageId);

      let lastMessageId = this.minimaxState.lastMessageId;
      for (const row of messageRows) {
        lastMessageId = Math.max(lastMessageId, Number(row.id) || 0);
        let data;
        try {
          data = JSON.parse(row.data_json);
        } catch {
          continue;
        }
        const sessionId = String(row.session_id);
        let agg = sessions.get(sessionId);
        if (!agg) {
          agg = newSessionAgg('minimax-code', sessionId);
          sessions.set(sessionId, agg);
        }

        const model =
          data.model ||
          data.context_usage_telemetry?.model ||
          '';
        if (model) {
          const mapping = this.minimaxState.modelByTurn;
          mapping.set(`${sessionId}|${data.turn_id || row.turn_id}`, model);
          // 只用于把 token 行关联回模型，旧条目没有保留价值，限制容量避免无限增长
          if (mapping.size > 4000) {
            const drop = mapping.size - 2000;
            let removed = 0;
            for (const key of mapping.keys()) {
              mapping.delete(key);
              if (++removed >= drop) break;
            }
          }
        }

        const ctx = data.context_usage;
        if (ctx && Number(ctx.usedTokens) > 0) {
          const components = {};
          for (const item of ctx.components || []) {
            if (!item || !item.kind) continue;
            components[String(item.kind).toLowerCase()] = Number(item.tokens) || 0;
          }
          agg.context = {
            tokens: Number(ctx.usedTokens) || 0,
            window: Number(ctx.contextWindowTokens) || 0,
            byCategory: components,
            at: Number(row.created_at_ms) || now,
            cwd: '',
          };
        }

        const usage = data.usage || {};
        const duration = Number(usage.request_duration_ms) || Number(data.thinking_duration_ms) || 0;
        if (duration > 0) {
          agg.latency.push({
            at: Number(row.created_at_ms) || now,
            ttft: Number(data.thinking_duration_ms) || 0,
            duration,
            finish: data.finish_reason || '',
            model,
          });
        }
      }
      this.minimaxState.lastMessageId = lastMessageId;

      // ---- 2) token 用量表：精确的输入/输出/缓存拆分 ----
      const rows = db
        .prepare(
          `SELECT id, session_id, turn_id, model, ts, input_tokens, output_tokens, reasoning_tokens,
                  cache_read_tokens, cache_write_tokens, cost_usd, agent_name
             FROM local_runtime_token_usage
            WHERE id > ?
            ORDER BY id ASC`,
        )
        .all(lastId);

      let maxId = lastId;
      for (const row of rows) {
        maxId = Math.max(maxId, Number(row.id) || 0);
        const key = String(row.session_id);
        let agg = sessions.get(key);
        if (!agg) {
          agg = newSessionAgg('minimax-code', key);
          sessions.set(key, agg);
        }
        const model =
          row.model ||
          this.minimaxState.modelByTurn.get(`${key}|${row.turn_id}`) ||
          'MiniMax';
        recordEvent(agg, {
          ts: Number(row.ts) || now,
          model,
          input: Number(row.input_tokens) || 0,
          output: Number(row.output_tokens) || 0,
          cacheRead: Number(row.cache_read_tokens) || 0,
          cacheWrite: Number(row.cache_write_tokens) || 0,
          reasoning: Number(row.reasoning_tokens) || 0,
        });
      }
      this.minimaxState.lastId = maxId;

      // ---- 3) 补齐会话标题与工作区 ----
      const sessionRows = db
        .prepare(
          `SELECT session_id, title, workspace_dir, updated_at_ms
             FROM local_runtime_sessions`,
        )
        .all();
      for (const row of sessionRows) {
        const agg = sessions.get(String(row.session_id));
        if (!agg) continue;
        if (!agg.title && row.title) agg.title = row.title;
        if (!agg.cwd && row.workspace_dir) agg.cwd = row.workspace_dir;
      }
    } catch {
      /* 数据库被占用时跳过 */
    } finally {
      db.close();
    }
  }

  /* ----------------------------- Codex ----------------------------- */

  #collectCodex(now) {
    const db = openReadonly(CODEX_DB);
    if (!db) return;
    try {
      const rows = db
        .prepare(
          `SELECT id, title, cwd, model_provider, tokens_used, updated_at
             FROM threads`,
        )
        .all();
      for (const row of rows) {
        const key = String(row.id);
        let agg = this.codexState.sessions.get(key);
        if (!agg) {
          agg = newSessionAgg('codex', key, { title: row.title, cwd: row.cwd });
          /*
           * 重启后恢复基线：归档里记着这个线程已经记过多少 token。
           * 没有这条基线，整段历史会被当成"新增"再记一遍。
           */
          const baseline = this.store.getCodexTokens(key);
          if (baseline > 0) {
            agg.usage.input = baseline;
          }
          this.codexState.sessions.set(key, agg);
        }
        const tokens = Number(row.tokens_used) || 0;
        const ts = (Number(row.updated_at) || 0) * 1000 || now;
        const used = agg.usage.input + agg.usage.output;
        if (tokens > used) {
          // Codex 只给总量，按总量差额补记（无法拆分为输入/输出）。
          // 必须走 recordEvent，否则这部分用量不会进入按日归档。
          recordEvent(agg, {
            ts,
            model: row.model_provider || 'codex',
            input: tokens - used,
            output: 0,
          });
        }
        // 把已归档的累计量写进检查点，供下次重启恢复基线。
        this.store.setCodexTokens(key, Math.max(tokens, used));
        if (ts > agg.lastAt) agg.lastAt = ts;
        if (!agg.model && row.model_provider) agg.model = row.model_provider;
      }
    } catch {
      /* 忽略 */
    } finally {
      db.close();
    }
  }

  /* --------------------------- Claude Code --------------------------- */

  async #collectClaude(now) {
    const files = await listJsonlSessions(CLAUDE_ROOT, 3);
    for (const { file, stat } of files) {
      let state = this.fileState.get(file);
      if (!state) {
        state = { tail: new JsonlTail(), agg: newSessionAgg('claude-code', path.basename(file, '.jsonl')) };
        this.fileState.set(file, state);
      }
      let records;
      try {
        records = await state.tail.readNew(file, stat.size);
      } catch {
        continue;
      }
      for (const record of records) {
        // 会话标题：优先 summary 记录，其次第一条用户消息
        if (!state.agg.title) {
          if (record.type === 'summary' && typeof record.summary === 'string') {
            state.agg.title = record.summary.slice(0, 140);
          } else if (record.type === 'user') {
            const text = firstUserText(record);
            if (text) state.agg.title = text.slice(0, 140);
          }
        }
        if (!state.agg.cwd && record.cwd) state.agg.cwd = record.cwd;

        const usage = record?.message?.usage;
        if (!usage) continue;
        const model = record.message?.model || '';
        if (!model || model === '<synthetic>') continue; // 合成消息无真实用量
        const ts = record.timestamp ? Date.parse(record.timestamp) : 0;
        recordEvent(state.agg, {
          ts: Number.isFinite(ts) && ts > 0 ? ts : now,
          model,
          input: Number(usage.input_tokens) || 0,
          output: Number(usage.output_tokens) || 0,
          cacheRead: Number(usage.cache_read_input_tokens) || 0,
          cacheWrite: Number(usage.cache_creation_input_tokens) || 0,
          reasoning: Number(usage.output_tokens_details?.thinking_tokens) || 0,
          cwd: record.cwd,
        });
      }
      pruneBuckets(state.agg, now);
    }
  }

  /* ---------------------------- CodeBuddy ---------------------------- */

  async #collectCodebuddy(now) {
    const files = await listJsonlSessions(CODEBUDDY_ROOT, 4);
    for (const { file, stat } of files) {
      let state = this.fileState.get(file);
      if (!state) {
        state = {
          tail: new JsonlTail(),
          agg: newSessionAgg('codebuddy', path.basename(file, '.jsonl')),
        };
        this.fileState.set(file, state);
      }
      let records;
      try {
        records = await state.tail.readNew(file, stat.size);
      } catch {
        continue;
      }
      for (const record of records) {
        const ts = Number(record.timestamp) || now;

        if (record.type === 'ai-title' && !state.agg.title) {
          const title = typeof record.aiTitle === 'string' ? record.aiTitle : '';
          if (title.trim()) state.agg.title = title.trim().slice(0, 140);
        }
        if (record.cwd && !state.agg.cwd) state.agg.cwd = record.cwd;

        if (record.type === 'context-usage') {
          state.agg.context = {
            tokens: Number(record.contextTokens) || 0,
            byCategory: record.usageByCategory || {},
            at: ts,
            cwd: record.cwd || '',
          };
          if (record.cwd && !state.agg.cwd) state.agg.cwd = record.cwd;
          continue;
        }

        const provider = record.providerData;
        const raw = provider?.rawUsage;
        if (!raw) continue;

        const completion = Number(raw.completion_tokens) || 0;
        const reasoning =
          Number(raw.completion_thinking_tokens) ||
          Number(raw.completion_tokens_details?.reasoning_tokens) ||
          0;
        const cacheRead =
          Number(raw.prompt_cache_hit_tokens) ||
          Number(raw.cache_read_input_tokens) ||
          Number(raw.cached_tokens) ||
          0;
        const cacheWrite =
          Number(raw.prompt_cache_write_tokens) || Number(raw.cache_creation_input_tokens) || 0;
        // prompt_tokens 里已经包含命中缓存的部分，未命中部分才是真正的"新输入"。
        const miss =
          Number(raw.prompt_cache_miss_tokens) ||
          Math.max(0, (Number(raw.prompt_tokens) || 0) - cacheRead);

        recordEvent(state.agg, {
          ts,
          model: provider.model || provider.requestModelName || '未知模型',
          input: miss,
          output: Math.max(0, completion - reasoning),
          cacheRead,
          cacheWrite,
          reasoning,
          cwd: record.cwd,
        });

        const calls = Array.isArray(raw.model_calls) ? raw.model_calls : [];
        for (const call of calls) {
          state.agg.latency.push({
            at: ts,
            ttft: Number(call.time_to_first_token_ms) || 0,
            duration: Number(call.duration_ms) || 0,
            finish: call.finish_reason || '',
            model: call.model || provider.model || '',
          });
        }
      }
      pruneBuckets(state.agg, now);
    }
  }

  /* ------------------------------ 汇总 ------------------------------ */

  #merge(now) {
    const bySession = [];
    const byHour = new Map();
    const latencySamples = [];
    const context = [];
    // 按日明细：day -> { day, usage, byTool: Map, byModel: Map }
    const dayRows = new Map();

    const allSessions = [
      ...this.minimaxState.sessions.values(),
      ...this.codexState.sessions.values(),
      ...[...this.fileState.values()].map((state) => state.agg),
    ];

    for (const agg of allSessions) {
      if (agg.usage.calls === 0 && !agg.context && agg.usage.input === 0) continue;

      // 把「天 + 模型」复合键还原成按日明细，供归档使用。
      for (const [key, usage] of agg.byDayModel) {
        const sep = key.indexOf(DAY_SEP);
        const day = key.slice(0, sep);
        const model = key.slice(sep + 1);
        let row = dayRows.get(day);
        if (!row) {
          row = { day, usage: emptyUsage(), byTool: new Map(), byModel: new Map() };
          dayRows.set(day, row);
        }
        addUsage(row.usage, usage);
        bucket(row.byTool, agg.tool, usage);

        let models = row.byModel.get(agg.tool);
        if (!models) {
          models = new Map();
          row.byModel.set(agg.tool, models);
        }
        bucket(models, model, usage);
      }
      for (const [hour, usage] of agg.byHour) bucket(byHour, hour, usage);

      // 延迟样本原本只带 model，这里补上所属工具，
      // 才能按 AI Agent 分别统计延迟。
      for (const sample of agg.latency) {
        latencySamples.push({ ...sample, tool: agg.tool });
      }

      if (agg.context && agg.context.tokens > 0) {
        context.push({
          tool: agg.tool,
          id: agg.id,
          title: agg.title,
          tokens: agg.context.tokens,
          window: agg.context.window || 0,
          byCategory: agg.context.byCategory,
          at: agg.context.at,
        });
      }

      // 会话内可能先后用了不同模型（如 haiku 切 opus，或主模型 + 总结模型），
      // 带上逐模型用量，估价时才能分别计价再累加。
      const models = [...agg.byModel.entries()]
        .map(([model, usage]) => ({ model, usage }))
        .sort((a, b) => totalTokens(b.usage) - totalTokens(a.usage));

      bySession.push({
        tool: agg.tool,
        id: agg.id,
        title: agg.title,
        cwd: agg.cwd,
        // 展示主力模型（用量最大的那个），而不是"第一条消息的模型"
        model: models[0]?.model || agg.model,
        models,
        usage: { ...agg.usage },
        total: totalTokens(agg.usage),
        lastAt: agg.lastAt,
      });
    }

    // ---- 归档：以落盘归档为准重算总量 ----
    // 源日志（Claude Code / CodeBuddy 的 projects/*.jsonl）会在 30 天后被清理，
    // 只看活数据的话历史会跟着塌陷。这里把活数据并进归档，
    // 总量 / 按工具 / 按模型 / 按天 全部由归档重算，日志被删也不掉数据。
    this.store.merge([...dayRows.values()]);
    const archive = this.store.aggregate();
    const totals = archive.totals;
    const byTool = archive.byTool;
    const byModel = archive.byModel;
    const byDay = archive.days;

    /*
     * 活跃天数：按归档的逐日拆分统计，而不是只看活数据。
     * 归档保留了每个工具 / 模型每天的用量，日志被清理后历史天数依然算得准。
     */
    const toolActiveDays = new Map();
    const modelActiveDays = new Map();
    for (const row of byDay) {
      for (const tool of Object.keys(row.byTool || {})) {
        if (!toolActiveDays.has(tool)) toolActiveDays.set(tool, new Set());
        toolActiveDays.get(tool).add(row.day);
      }
      for (const models of Object.values(row.byModel || {})) {
        for (const model of Object.keys(models)) {
          if (!modelActiveDays.has(model)) modelActiveDays.set(model, new Set());
          modelActiveDays.get(model).add(row.day);
        }
      }
    }
    // ---- 成本（按模型单价推算） ----
    let costUsd = 0;
    let pricedTokens = 0;
    let unpricedTokens = 0;
    const modelRows = [...byModel.values()].map((row) => {
      const { usd, basis, matched } = estimateCost(row.usage, row.model);
      costUsd += usd;
      if (basis === COST_BASIS.UNPRICED) unpricedTokens += totalTokens(row.usage);
      else pricedTokens += totalTokens(row.usage);
      return {
        tool: row.tool,
        model: row.model,
        usage: row.usage,
        total: totalTokens(row.usage),
        costUsd: usd,
        costBasis: basis,
        priceKey: matched,
      };
    });
    modelRows.sort((a, b) => b.total - a.total);

    /*
     * 按模型跨工具聚合。
     *
     * 上面的 modelRows 是 (工具 × 模型) 维度的，同一个模型出现在多个 Agent 下
     * 会重复出现；这里再聚合成"每个模型一份"，并记下它被哪些 Agent 用过。
     */
    const modelAgg = new Map();
    for (const row of modelRows) {
      let agg = modelAgg.get(row.model);
      if (!agg) {
        agg = {
          model: row.model,
          usage: emptyUsage(),
          costUsd: 0,
          costBasis: COST_BASIS.CALCULATED,
          priceKey: '',
          hasUnpriced: false,
          tools: new Map(),
        };
        modelAgg.set(row.model, agg);
      }
      addUsage(agg.usage, row.usage);
      agg.costUsd += row.costUsd;
      // 只要有一项没定价，整体就不能算"完全有价"；但若已算出金额，
      // 仍然按"已计算"呈现，避免把真实成本藏起来。
      if (row.costBasis === COST_BASIS.UNPRICED) agg.hasUnpriced = true;
      if (!agg.priceKey && row.priceKey) agg.priceKey = row.priceKey;
      agg.tools.set(row.tool, (agg.tools.get(row.tool) || 0) + row.total);
    }
    const modelAggRows = [...modelAgg.values()]
      .map((agg) => ({
        model: agg.model,
        usage: agg.usage,
        total: totalTokens(agg.usage),
        costUsd: agg.costUsd,
        costBasis:
          agg.hasUnpriced && agg.costUsd <= 0 ? COST_BASIS.UNPRICED : COST_BASIS.CALCULATED,
        priceKey: agg.priceKey,
        tools: [...agg.tools.entries()]
          .map(([tool, total]) => ({ tool, total }))
          .sort((a, b) => b.total - a.total),
        activeDays: modelActiveDays.get(agg.model)?.size || 0,
      }))
      .sort((a, b) => b.total - a.total);

    const toolRows = [...byTool.entries()]
      .map(([tool, usage]) => {
        const rows = modelRows.filter((row) => row.tool === tool);
        const usd = rows.reduce((sum, row) => sum + row.costUsd, 0);
        const unpriced = rows.some((row) => row.costBasis === COST_BASIS.UNPRICED);
        return {
          tool,
          usage: { ...usage },
          total: totalTokens(usage),
          costUsd: usd,
          activeDays: toolActiveDays.get(tool)?.size || 0,
          costBasis: unpriced
            ? usd > 0
              ? COST_BASIS.CALCULATED
              : COST_BASIS.UNPRICED
            : COST_BASIS.CALCULATED,
        };
      })
      .sort((a, b) => b.total - a.total);

    const sessionRows = bySession
      .map((row) => {
        // 逐模型计价后累加：单会话混用不同价位的模型时，按首条消息的模型估价会偏差很大。
        let usd = 0;
        let hasUnpriced = false;
        let priced = 0;
        for (const item of row.models || []) {
          const result = estimateCost(item.usage, item.model);
          usd += result.usd;
          if (result.basis === COST_BASIS.UNPRICED) hasUnpriced = true;
          else priced += 1;
        }
        const basis =
          hasUnpriced && usd <= 0 && priced === 0 ? COST_BASIS.UNPRICED : COST_BASIS.CALCULATED;
        return { ...row, costUsd: Number(usd.toFixed(6)), costBasis: basis };
      })
      .sort((a, b) => b.total - a.total);

    // ---- 缓存命中率 ----
    const cacheEligible = totals.input + totals.cacheRead;
    const cacheHitRate = cacheEligible > 0 ? totals.cacheRead / cacheEligible : 0;

    // ---- 延迟统计 ----
    const valid = latencySamples.filter((item) => item.duration > 0);
    const ttfts = valid.map((item) => item.ttft).filter((value) => value > 0).sort((a, b) => a - b);
    const durations = valid.map((item) => item.duration).sort((a, b) => a - b);
    const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
    const percentile = (list, p) =>
      list.length ? list[Math.min(list.length - 1, Math.floor(list.length * p))] : 0;

    // ---- 按工具 / 按模型的延迟分布 ----
    // 延迟样本只覆盖最近若干次请求（活数据窗口），不是全量归档。
    const latencyByTool = new Map();
    const latencyByModel = new Map();
    for (const item of valid) {
      if (item.tool) {
        if (!latencyByTool.has(item.tool)) latencyByTool.set(item.tool, []);
        latencyByTool.get(item.tool).push(item);
      }
      if (item.model) {
        if (!latencyByModel.has(item.model)) latencyByModel.set(item.model, []);
        latencyByModel.get(item.model).push(item);
      }
    }
    const summarize = (items) => {
      const durations = items.map((item) => item.duration).sort((a, b) => a - b);
      const ttfts = items.map((item) => item.ttft).filter((value) => value > 0).sort((a, b) => a - b);
      return {
        count: items.length,
        avgDuration: Math.round(avg(durations)),
        p90Duration: Math.round(percentile(durations, 0.9)),
        avgTtft: Math.round(avg(ttfts)),
      };
    };
    const latencyForTool = new Map();
    for (const [tool, items] of latencyByTool) latencyForTool.set(tool, summarize(items));
    const latencyForModel = new Map();
    for (const [model, items] of latencyByModel) latencyForModel.set(model, summarize(items));

    // ---- 燃烧速率 ----
    const hourAgo = now - 3600_000;
    const dayAgo = now - 86_400_000;
    let last1h = 0;
    let last24h = 0;
    for (const [epochHour, usage] of byHour) {
      const hourStart = epochHour * 3_600_000;
      if (hourStart >= hourAgo) last1h += totalTokens(usage);
      if (hourStart >= dayAgo) last24h += totalTokens(usage);
    }

    // ---- 热力图（最近 52 周，与前端 HEAT_WEEKS 一致） ----
    const heatmap = [];
    const heatStart = new Date(now);
    heatStart.setHours(0, 0, 0, 0);
    heatStart.setDate(heatStart.getDate() - heatStart.getDay() - (52 * 7 - 1));
    for (const row of byDay) {
      const ts = new Date(row.day + "T00:00:00").getTime();
      if (ts >= heatStart.getTime()) heatmap.push({ day: row.day, total: row.total });
    }
    heatmap.sort((a, b) => (a.day < b.day ? -1 : 1));

    const coverage = {
      'minimax-code': { ok: this.minimaxState.sessions.size > 0, source: 'runtime-state.sqlite' },
      'claude-code': {
        ok: [...this.fileState.values()].some((s) => s.agg.tool === 'claude-code' && s.agg.usage.calls > 0),
        source: 'projects/*.jsonl',
      },
      codebuddy: {
        ok: [...this.fileState.values()].some((s) => s.agg.tool === 'codebuddy' && s.agg.usage.calls > 0),
        source: 'projects/*.jsonl',
      },
      codex: { ok: this.codexState.sessions.size > 0, source: 'state_5.sqlite' },
      gemini: { ok: false, source: '本机无 token 字段' },
      antigravity: { ok: false, source: '本机无 token 字段' },
    };

    return {
      generatedAt: now,
      totals: { ...totals, total: totalTokens(totals) },
      cost: {
        usd: Number(costUsd.toFixed(4)),
        basis: pricedTokens > 0 ? COST_BASIS.CALCULATED : COST_BASIS.UNPRICED,
        pricedTokens,
        unpricedTokens,
      },
      cacheHitRate,
      byTool: toolRows.map((row) => ({
        ...row,
        latency: latencyForTool.get(row.tool) || null,
      })),
      byModel: modelRows.slice(0, 40),
      // 按模型跨工具聚合：同一个模型只出现一次，并带上用它的 Agent 列表
      byModelAgg: modelAggRows.slice(0, 40).map((row) => ({
        ...row,
        latency: latencyForModel.get(row.model) || null,
      })),
      bySession: sessionRows.slice(0, 60),
      byDay,
      byHour: [...byHour.entries()]
        .map(([epochHour, usage]) => ({
          hour: hourLabel(epochHour),
          at: epochHour * 3_600_000,
          total: totalTokens(usage),
          usage: { ...usage },
        }))
        .sort((a, b) => a.at - b.at),
      heatmap,
      latency: {
        count: valid.length,
        avgTtft: Math.round(avg(ttfts)),
        p90Ttft: Math.round(percentile(ttfts, 0.9)),
        avgDuration: Math.round(avg(durations)),
        p90Duration: Math.round(percentile(durations, 0.9)),
        samples: latencySamples.slice(-120),
      },
      context: context.sort((a, b) => b.tokens - a.tokens).slice(0, 20),
      burn: {
        last1h,
        last24h,
        perMinute: Math.round(last1h / 60),
      },
      coverage,
      archive: this.store.stats(),
    };
  }

  /** 采集一次用量快照。 */
  async collect(now = Date.now()) {
    /*
     * 实例级互斥：外部（/api/usage、桌面端推送）可能并发调用。
     * 没有这层锁，两个并发采集会同时推进 JSONL offset，导致重复计数。
     */
    if (this.#inflight) return this.#inflight;
    const task = (async () => {
      await Promise.all([
        this.#collectClaude(now),
        this.#collectCodebuddy(now),
        this.#collectCodex(now),
        this.#collectMinimax(now),
      ]);
      // 清理源日志已被删除的会话状态，避免无限堆积。
      await this.#pruneMissingFiles();
      this.lastCollectedAt = now;
      const snapshot = this.#merge(now);
      // 归档过期清理（400 天窗口），每次合并后顺带跑一次，成本极低。
      this.store.prune(now);
      // 归档节流落盘：轮询很频繁，没必要每次都写盘。
      if (this.store.dirty && Date.now() - this.store.lastSavedAt > 20_000) {
        this.store.save();
      }
      return snapshot;
    })();
    this.#inflight = task;
    try {
      return await task;
    } finally {
      if (this.#inflight === task) this.#inflight = null;
    }
  }

  /** 内存中的会话状态对应的文件若已消失，清掉它。 */
  async #pruneMissingFiles() {
    if (this.fileState.size === 0) return;
    const existing = new Set();
    for (const [root] of [
      [CLAUDE_ROOT],
      [CODEBUDDY_ROOT],
    ]) {
      try {
        const files = await listJsonlSessions(root, 4);
        for (const item of files) existing.add(item.file);
      } catch {
        /* 目录不可读就跳过清理，宁可留着也不误删 */
        return;
      }
    }
    for (const file of [...this.fileState.keys()]) {
      if (!existing.has(file)) this.fileState.delete(file);
    }
  }
}
