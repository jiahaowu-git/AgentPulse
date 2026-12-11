/**
 * 模型定价表（美元 / 每百万 token）。
 *
 * 设计原则（借鉴 ccusage / codeburn 的做法）：
 *   1. 未知模型**绝不猜价**，一律标记为 `unpriced`。
 *   2. 每个金额都带来源标记：`recorded` = 数据源自己报了成本；
 *      `calculated` = 由本表推算；`unpriced` = 没有可用价格。
 *   3. 用户可在 `~/.minimax/ai-agent-board/pricing.json` 覆盖任意模型的单价。
 *
 * 价格随厂商调整而变化，这里放的是**参考默认值**，请按自己的套餐/合同校准。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 成本来源标记。 */
export const COST_BASIS = {
  RECORDED: 'recorded', // 数据源自带成本
  CALCULATED: 'calculated', // 由定价表推算
  UNPRICED: 'unpriced', // 无可用价格
};

/**
 * 定价覆盖文件位置。
 *
 * 与归档一致：跟随 `--data-dir`（`MAVIS_DATA_DIR`），默认 `~/.minimax`。
 * 之前硬编码 homedir，导致指定 dataDir 时定价仍读旧位置。
 */
export function resolveOverrideFile(dataDir) {
  const base = dataDir || process.env.MAVIS_DATA_DIR || path.join(os.homedir(), '.minimax');
  return path.join(base, 'ai-agent-board', 'pricing.json');
}

const OVERRIDE_FILE = resolveOverrideFile();

/**
 * 默认价格表。键为「模型名的归一化前缀」，值为每百万 token 的美元单价。
 * 匹配时按 key 长度从长到短做包含匹配，避免 `gpt-6` 抢走 `gpt-6.2-sol`。
 *
 * 数据核验时间：2026-12-03。各厂商随时可能调价，请按自己的合同校准；
 * 也可以在 `~/.minimax/ai-agent-board/pricing.json` 里覆盖任意条目。
 */
const DEFAULT_PRICES = {
  // ---- Anthropic ----
  'claude-fable-5.2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-opus-5.5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5.5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-haiku-5.5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-opus-4-1': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 },

  // ---- OpenAI ----
  'gpt-6.2-astra': { input: 8, output: 40, cacheWrite: 0, cacheRead: 0.4 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheWrite: 0, cacheRead: 0.1 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheWrite: 0, cacheRead: 0.05 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheWrite: 0, cacheRead: 0.01 },
  'gpt-5.1': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.125 },
  'gpt-5-codex': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheWrite: 0, cacheRead: 0.025 },
  'gpt-5': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.125 },
  'gpt-4.1': { input: 2, output: 8, cacheWrite: 0, cacheRead: 0.5 },

  // ---- Google ----
  'gemini-3.1-pro': { input: 2, output: 12, cacheWrite: 0, cacheRead: 0.2 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheWrite: 0, cacheRead: 0.1875 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.31 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheWrite: 0, cacheRead: 0.075 },

  // ---- 国内厂商（美元标价，均取各自官方国际站 / 离峰价） ----
  // MiniMax-M3.1-Flash：$0.15 / $0.60 / 缓存读 $0.015
  'minimax-m3.1-flash': { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.015 },
  'minimax-m3': { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.06 },
  'minimax-m2.1': { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.03 },
  'minimax-m2': { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.03 },
  // DeepSeek-V4.1-Flash：离峰 $0.15 / $0.60 / 缓存命中 $0.003（高峰翻倍）
  'deepseek-v4.1-flash': { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.003 },
  'deepseek-v4-pro': { input: 0.66, output: 1.98, cacheWrite: 0, cacheRead: 0.022 },
  'deepseek-v3.2': { input: 0.28, output: 0.42, cacheWrite: 0, cacheRead: 0.028 },
  // GLM-5.4：国际站 $1.40 / $4.40 / 缓存命中 $0.26（国内 ¥8 / ¥28 / ¥2）
  'glm-5.4': { input: 1.4, output: 4.4, cacheWrite: 0, cacheRead: 0.26 },
  'glm-5.3': { input: 1.4, output: 4.4, cacheWrite: 0, cacheRead: 0.26 },
  'glm-4.6': { input: 0.6, output: 2.2, cacheWrite: 0, cacheRead: 0.11 },
  // 混元 4 Flash 免费版：确实免费
  'hy4-flash-free': { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  // Kimi K2 / Qwen3 / 豆包 Seed
  'kimi-k2': { input: 0.6, output: 2.5, cacheWrite: 0, cacheRead: 0.15 },
  'qwen3-coder': { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.075 },
  'qwen3-max': { input: 1.2, output: 6, cacheWrite: 0, cacheRead: 0.3 },
  'doubao-seed-1.6': { input: 0.8, output: 2, cacheWrite: 0, cacheRead: 0.2 },
};

/** 把用户覆盖文件合并进默认表。 */
function loadOverrides(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed;
  } catch {
    return {};
  }
}

let overrideFile = OVERRIDE_FILE;
let cachedTable = null;
let cachedStamp = '';

/**
 * 指定定价覆盖文件所在的数据目录（`--data-dir`）。
 * 由 UsageCollector 构造时调用，保持与归档同一个根目录。
 */
export function configurePricing(dataDir) {
  if (!dataDir) return;
  const next = resolveOverrideFile(dataDir);
  if (next === overrideFile) return;
  overrideFile = next;
  cachedTable = null;
  cachedStamp = '';
}

/**
 * 读取定价表（默认 + 用户覆盖）。
 *
 * 缓存键用文件的 (mtimeMs, size)：改一次文件才重读，
 * 不再是每次查价都同步读盘 + 排序。
 */
function table() {
  let stamp = 'none';
  try {
    const info = fs.statSync(overrideFile);
    stamp = `${info.mtimeMs}:${info.size}`;
  } catch {
    stamp = 'none';
  }
  if (cachedTable && cachedStamp === stamp) return cachedTable;
  const overrides = stamp === 'none' ? {} : loadOverrides(overrideFile);
  cachedTable = { ...DEFAULT_PRICES, ...overrides };
  cachedStamp = stamp;
  // 键按长度降序预先排好，避免每次查价都排序
  cachedKeys = Object.keys(cachedTable).sort((a, b) => b.length - a.length);
  return cachedTable;
}

let cachedKeys = [];

/** 归一化模型名：小写、去厂商前缀与空白。 */
export function normalizeModel(model) {
  if (!model) return '';
  return String(model)
    .toLowerCase()
    .trim()
    .replace(/^(?:anthropic|openai|google|azure|bedrock|vertex)[/:]/, '')
    .trim()
    .replace(/\s+/g, '-')
    // 首尾残留的连字符会破坏最长键匹配（' gpt-5 ' → '-gpt-5-'）
    .replace(/^-+|-+$/g, '');
}

/**
 * 查某个模型的价格。
 * @returns {{input:number,output:number,cacheWrite:number,cacheRead:number}|null}
 */
export function priceFor(model) {
  const name = normalizeModel(model);
  if (!name) return null;
  const prices = table();
  for (const key of cachedKeys) {
    if (name.includes(key)) return { ...prices[key], matched: key };
  }
  return null;
}

/**
 * 依据 token 构成估算成本（美元）。
 *
 * @param {{input:number,output:number,cacheRead:number,cacheWrite:number}} usage
 * @param {string} model
 * @returns {{usd:number, basis:string, matched:string|null}}
 */
export function estimateCost(usage, model) {
  const price = priceFor(model);
  if (!price) return { usd: 0, basis: COST_BASIS.UNPRICED, matched: null };
  const per = (count) => (count || 0) / 1_000_000;
  const usd =
    per(usage.input) * (price.input || 0) +
    per(usage.output) * (price.output || 0) +
    per(usage.cacheRead) * (price.cacheRead || 0) +
    per(usage.cacheWrite) * (price.cacheWrite || 0);
  return { usd: Number(usd.toFixed(6)), basis: COST_BASIS.CALCULATED, matched: price.matched };
}

export const PRICING_OVERRIDE_PATH = OVERRIDE_FILE;
/** 当前实际使用的覆盖文件路径（可能已被 configurePricing 改写）。 */
export function currentOverrideFile() {
  return overrideFile;
}
export const DEFAULT_PRICE_TABLE = DEFAULT_PRICES;
