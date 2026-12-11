/**
 * 用量归档：把「按天」聚合后的 token 用量单独落盘保存。
 *
 * 背景：Claude Code / CodeBuddy 会在 30 天后清理会话日志
 * （~/.claude/projects 下的 *.jsonl、~/.codebuddy/projects 下的 *.jsonl），
 * 日志一旦被删，看板上的历史统计就会跟着塌陷 —— 趋势图出现断崖、热力图丢格子、
 * 累计成本被"洗掉"一大截。
 *
 * 本模块把每天的聚合结果单独存一份，即使原始日志被清理，归档里的历史依然可读。
 *
 * 归档以「天」为最小粒度，保存三份维度：
 *   usage    —— 该天全部 token 之和
 *   byTool   —— 该天按 AI 工具拆分
 *   byModel  —— 该天按 (工具, 模型) 拆分
 *
 * 两种合并语义要分清楚：
 *   mergeUsage / bucketMax —— 「逐字段取大」。活数据可能因为日志被清理而变小，
 *                              此时保留归档里的历史值；活数据更大时以活数据为准。
 *                              这样既能承接被清理的旧数据，又不会重复采集导致翻倍。
 *   addUsage   / bucketSum —— 「求和」。跨天汇总成总量时用。
 *
 * 成本不落盘 —— 归档只存 token，金额在读取时按当前定价表实时推算，
 * 因此改一次 pricing.json 就能让全部历史金额同步重算。
 */
import fs from 'node:fs';
import path from 'node:path';

import { defaultDataDir } from './runtime-store.js';

const ARCHIVE_DIR = 'ai-agent-board';
const ARCHIVE_FILE = 'usage-archive.json';
const ARCHIVE_VERSION = 1;

/** 归档保留天数（一年多一点，足够画同比）。 */
const KEEP_DAYS = 400;

/** 复合键分隔符：工具 id 与模型名里都不会出现竖线。 */
const SEP = '|';

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'calls'];

/** 归一化数字：非法、负数、NaN 一律按 0 处理，避免脏数据污染归档。 */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0 };
}

/** 求和合并：跨天汇总成总量时用。 */
export function addUsage(target, source) {
  for (const field of FIELDS) target[field] += num(source?.[field]);
  return target;
}

/** 逐字段取大：活数据可能因日志被清理而变小，此时保留归档中的历史值。 */
export function mergeUsage(target, source) {
  for (const field of FIELDS) {
    const value = num(source?.[field]);
    if (value > num(target[field])) target[field] = value;
  }
  return target;
}

export function totalTokens(usage) {
  return (
    num(usage?.input) + num(usage?.output) + num(usage?.cacheRead) + num(usage?.cacheWrite)
  );
}

/** 求和桶：Map<key, usage>。 */
function bucketSum(map, key, usage) {
  let current = map.get(key);
  if (!current) {
    current = emptyUsage();
    map.set(key, current);
  }
  return addUsage(current, usage);
}

/** 取大桶：Map<key, usage>。 */
function bucketMax(map, key, usage) {
  let current = map.get(key);
  if (!current) {
    current = emptyUsage();
    map.set(key, current);
  }
  return mergeUsage(current, usage);
}

export class UsageStore {
  constructor({ dataDir } = {}) {
    this.dataDir = dataDir || defaultDataDir();
    this.dir = path.join(this.dataDir, ARCHIVE_DIR);
    this.file = path.join(this.dir, ARCHIVE_FILE);
    /** @type {Map<string, {usage: object, byTool: Map<string, object>, byModel: Map<string, Map<string, object>>}>} */
    this.days = new Map();
    /*
     * Codex 累计用量检查点：threadId -> 已归档的 tokens_used。
     *
     * Codex 的 threads 表只给累计总量，没有增量信息。服务重启后内存归零，
     * 若不持久化基线，整段历史都会被当成"新增"重复记到重启当天。
     */
    this.codexCheckpoints = new Map();
    this.dirty = false;
    this.loadedAt = 0;
    this.lastSavedAt = 0;
  }

  /* ------------------------------ 读写 ------------------------------ */

  /** 从磁盘载入归档。任何异常都只降级为「空归档」，绝不阻断看板。 */
  load() {
    this.loadedAt = Date.now();
    try {
      if (!fs.existsSync(this.file)) return false;
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== ARCHIVE_VERSION || !parsed.days) return false;
      // 回填归档文件的写入时间，前端才能显示"上次归档于…"。
      this.lastSavedAt = Number(parsed.updatedAt) || 0;

      let kept = 0;
      for (const [day, entry] of Object.entries(parsed.days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !entry) continue;
        const record = {
          usage: emptyUsage(),
          byTool: new Map(),
          byModel: new Map(),
        };
        mergeUsage(record.usage, entry.usage);
        for (const [tool, usage] of Object.entries(entry.byTool || {})) {
          bucketSum(record.byTool, tool, usage);
        }
        for (const [tool, models] of Object.entries(entry.byModel || {})) {
          if (!models || typeof models !== 'object') continue;
          let inner = record.byModel.get(tool);
          if (!inner) {
            inner = new Map();
            record.byModel.set(tool, inner);
          }
          for (const [model, usage] of Object.entries(models)) {
            bucketSum(inner, model, usage);
          }
        }
        if (record.usage.calls > 0 || totalTokens(record.usage) > 0) {
          this.days.set(day, record);
          kept += 1;
        }
      }
      // 恢复 Codex 检查点
      if (parsed.codexCheckpoints && typeof parsed.codexCheckpoints === 'object') {
        for (const [id, tokens] of Object.entries(parsed.codexCheckpoints)) {
          const value = num(tokens);
          if (value > 0) this.codexCheckpoints.set(String(id), value);
        }
      }
      return kept > 0;
    } catch {
      return false;
    }
  }

  /** 原子写入：先写临时文件再改名，避免进程被杀时留下半截 JSON。 */
  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const payload = {
        version: ARCHIVE_VERSION,
        updatedAt: Date.now(),
        days: this.#serialize(),
        codexCheckpoints: Object.fromEntries(this.codexCheckpoints),
      };
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.file);
      this.dirty = false;
      this.lastSavedAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  #serialize() {
    const out = {};
    for (const [day, entry] of this.days) {
      const byTool = {};
      for (const [tool, usage] of entry.byTool) byTool[tool] = { ...usage };
      const byModel = {};
      for (const [tool, models] of entry.byModel) {
        const inner = {};
        for (const [model, usage] of models) inner[model] = { ...usage };
        byModel[tool] = inner;
      }
      out[day] = { usage: { ...entry.usage }, byTool, byModel };
    }
    return out;
  }

  /* ------------------------------ 合并 ------------------------------ */

  /**
   * 把活数据的按日明细并入归档（逐字段取大）。
   * @param {Array<{day: string, usage: object, byTool: Map<string, object>, byModel: Map<string, Map<string, object>>}>} rows
   */
  merge(rows) {
    for (const row of rows || []) {
      if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.day)) continue;
      let record = this.days.get(row.day);
      if (!record) {
        record = { usage: emptyUsage(), byTool: new Map(), byModel: new Map() };
        this.days.set(row.day, record);
      }
      mergeUsage(record.usage, row.usage);
      for (const [tool, usage] of row.byTool || []) bucketMax(record.byTool, tool, usage);
      for (const [tool, models] of row.byModel || []) {
        let inner = record.byModel.get(tool);
        if (!inner) {
          inner = new Map();
          record.byModel.set(tool, inner);
        }
        for (const [model, usage] of models || []) bucketMax(inner, model, usage);
      }
      this.dirty = true;
    }
  }

  /* ------------------------------ 汇总 ------------------------------ */

  /** 从归档重算全局聚合（总量 / 按工具 / 按模型 / 按天）。 */
  aggregate() {
    const totals = emptyUsage();
    const byTool = new Map();
    const byModel = new Map();
    const days = [];

    for (const [day, entry] of this.days) {
      addUsage(totals, entry.usage);
      for (const [tool, usage] of entry.byTool) bucketSum(byTool, tool, usage);
      for (const [tool, models] of entry.byModel) {
        for (const [model, usage] of models) {
          const key = tool + SEP + model;
          let row = byModel.get(key);
          if (!row) {
            row = { tool, model, usage: emptyUsage(), tools: new Set([tool]) };
            byModel.set(key, row);
          }
          addUsage(row.usage, usage);
        }
      }
      days.push({
        day,
        usage: { ...entry.usage },
        total: totalTokens(entry.usage),
        // 带上按天拆分，调用方才能统计每个工具 / 模型的活跃天数
        byTool: Object.fromEntries([...entry.byTool].map(([tool, usage]) => [tool, usage])),
        byModel: Object.fromEntries(
          [...entry.byModel].map(([tool, models]) => [
            tool,
            Object.fromEntries([...models].map(([model, usage]) => [model, usage])),
          ]),
        ),
      });
    }

    days.sort((a, b) => (a.day < b.day ? -1 : 1));
    return { totals, byTool, byModel, days };
  }

  /* ------------------------------ 维护 ------------------------------ */

  /** 丢弃过老的归档条目。 */
  prune(now = Date.now()) {
    const cutoff = new Date(now - KEEP_DAYS * 86_400_000);
    const m = String(cutoff.getMonth() + 1).padStart(2, '0');
    const d = String(cutoff.getDate()).padStart(2, '0');
    const limit = `${cutoff.getFullYear()}-${m}-${d}`;
    let dropped = 0;
    for (const day of this.days.keys()) {
      if (day < limit) {
        this.days.delete(day);
        dropped += 1;
      }
    }
    if (dropped) this.dirty = true;
    return dropped;
  }

  /** 归档概览（给前端展示「已归档 N 天」）。 */
  stats() {
    const days = [...this.days.keys()].sort();
    return {
      file: this.file,
      days: days.length,
      oldest: days[0] || '',
      newest: days[days.length - 1] || '',
      updatedAt: this.lastSavedAt,
    };
  }

  /* --------------------------- Codex 检查点 --------------------------- */

  /** 读取某个 Codex 线程已归档的累计 token（没有则 0）。 */
  getCodexTokens(threadId) {
    return this.codexCheckpoints.get(String(threadId)) || 0;
  }

  /** 写入检查点；值变大才落盘，避免无意义的 dirty 抖动。 */
  setCodexTokens(threadId, tokens) {
    const id = String(threadId);
    const value = num(tokens);
    if (value <= (this.codexCheckpoints.get(id) || 0)) return false;
    this.codexCheckpoints.set(id, value);
    this.dirty = true;
    return true;
  }

  /** 检查点条目数（自检用）。 */
  get codexCheckpointCount() {
    return this.codexCheckpoints.size;
  }
}
