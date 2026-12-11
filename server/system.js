/**
 * 系统状态采集：CPU / 内存 / 网络的实时占用。
 *
 * 零外部依赖：
 *   CPU     —— node:os 的累计时间片做差分（第一次会短暂等待再采一次，给出真实占用）
 *   内存    —— node:os 的 totalmem / freemem，外加看板进程自身的 RSS
 *   网络    —— 各平台的**累计字节计数器**做差分，换算成每秒吞吐：
 *              Windows 用 netstat -e，Linux 读 /proc/net/dev，macOS 用 netstat -ib
 *
 * 只读系统状态，不碰任何凭据，也不写任何外部文件。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';

const COMMAND_TIMEOUT = 4000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 执行一条只读的系统命令；失败一律返回空串，不抛错。 */
function run(command, args, platform) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: COMMAND_TIMEOUT, windowsHide: true, encoding: 'buffer' },
      (error, stdout) => resolve(error ? '' : decode(stdout, platform)),
    );
  });
}

/**
 * 解码系统命令输出。
 *
 * Windows 中文版的 netstat 输出是 **GBK**，直接按 UTF-8 读会变成乱码，
 * 标签（Bytes / 字节）就匹配不上了。这里先试 GBK，解不出替换字符就采用，
 * 否则退回 UTF-8。
 */
function decode(buffer, platform) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''), 'utf8');
  if (!bytes.length) return '';
  const encodings = platform === 'win32' ? ['gbk', 'utf-8'] : ['utf-8'];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: false }).decode(bytes);
      if (!text.includes('\uFFFD')) return text;
    } catch {
      /* 换下一个编码 */
    }
  }
  return bytes.toString('utf8');
}

/** 累计 CPU 时间片：空闲 vs 总计（跨所有核心）。 */
function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const times = cpu.times || {};
    idle += times.idle || 0;
    total +=
      (times.user || 0) +
      (times.nice || 0) +
      (times.sys || 0) +
      (times.idle || 0) +
      (times.irq || 0);
  }
  return { idle, total };
}

/** Windows：netstat -e 的首行数据即「字节」行，给出累计收/发字节。 */
export function parseNetstatE(text) {
  const rows = text.split(/\r?\n/);
  // 先按标签找（英文 "Bytes" / 中文 "字节"）
  for (const row of rows) {
    const match = row.match(/^\s*(?:Bytes|字节)\s+(\d+)\s+(\d+)\s*$/i);
    if (match) return { received: Number(match[1]), sent: Number(match[2]) };
  }
  // 兜底：按位置取第一条「标签 + 两个数字」的数据行（字节行永远排第一）
  for (const row of rows) {
    const match = row.match(/^\s*\D+?\s+(\d+)\s+(\d+)\s*$/);
    if (match) return { received: Number(match[1]), sent: Number(match[2]) };
  }
  return null;
}

/** macOS：netstat -ib 的表头含 Ibytes / Obytes，逐行累加。 */
export function parseNetstatIb(text) {
  const rows = text.split(/\r?\n/);
  const header = rows.findIndex((row) => /Ibytes/i.test(row) && /Obytes/i.test(row));
  if (header < 0) return null;
  let received = 0;
  let sent = 0;
  let seen = false;
  for (const row of rows.slice(header + 1)) {
    const columns = row.trim().split(/\s+/);
    /*
     * 行尾固定是：Ibytes Opkts Oerrs Obytes Coll
     * 从末尾取，才能兼容 Address 列缺失（如 lo0 的 <Link#1>）导致的前移。
     */
    if (columns.length < 5) continue;
    const inBytes = Number(columns[columns.length - 5]);
    const outBytes = Number(columns[columns.length - 2]);
    if (!Number.isFinite(inBytes) || !Number.isFinite(outBytes)) continue;
    received += inBytes;
    sent += outBytes;
    seen = true;
  }
  return seen ? { received, sent } : null;
}

/** Linux：/proc/net/dev 逐网卡累加（跳过回环）。 */
async function readProcNetDev() {
  let text = '';
  try {
    text = await fs.readFile('/proc/net/dev', 'utf8');
  } catch {
    return null;
  }
  let received = 0;
  let sent = 0;
  for (const row of text.split('\n').slice(2)) {
    const colon = row.indexOf(':');
    if (colon < 0) continue;
    if (row.slice(0, colon).trim() === 'lo') continue;
    const columns = row.slice(colon + 1).trim().split(/\s+/);
    received += Number(columns[0]) || 0;
    sent += Number(columns[8]) || 0;
  }
  return { received, sent };
}

/** 取当前网络的累计字节计数。 */
async function netCounters(platform) {
  if (platform === 'win32') return parseNetstatE(await run('netstat', ['-e'], platform));
  if (platform === 'linux') return readProcNetDev();
  if (platform === 'darwin') return parseNetstatIb(await run('netstat', ['-ib'], platform));
  return null;
}

export class SystemMonitor {
  constructor() {
    this.platform = os.platform();
    this.cpuPrev = null;
    this.netPrev = null;
  }

  /** 采一次完整快照。 */
  async sample() {
    const cpu = await this.#sampleCpu();
    const memory = this.#sampleMemory();
    const network = await this.#sampleNetwork();
    return {
      updatedAt: Date.now(),
      platform: this.platform,
      cpu,
      memory,
      network,
    };
  }

  /**
   * CPU 占用：靠两次累计时间片的差分算出来。
   * 首次没有差分基准，短暂等 220ms 再采一次，这样第一帧也是真实数字而不是 0。
   */
  async #sampleCpu() {
    let current = cpuTotals();
    let previous = this.cpuPrev;
    if (!previous) {
      await sleep(220);
      previous = current;
      current = cpuTotals();
    }
    this.cpuPrev = current;

    const idleDelta = current.idle - previous.idle;
    const totalDelta = current.total - previous.total;
    const busy = totalDelta > 0 ? 1 - idleDelta / totalDelta : 0;
    return {
      percent: Math.max(0, Math.min(100, Math.round(busy * 100))),
      cores: os.cpus().length,
      loadAvg: os.loadavg(),
    };
  }

  /** 内存占用：系统整体 + 看板进程自身。 */
  #sampleMemory() {
    const total = os.totalmem();
    const free = os.freemem();
    const used = Math.max(0, total - free);
    const usage = process.memoryUsage();
    return {
      total,
      free,
      used,
      percent: total > 0 ? Math.round((used / total) * 100) : 0,
      processRss: usage.rss,
      processHeap: usage.heapUsed,
    };
  }

  /** 网络吞吐：累计字节差分 → 每秒上下行。 */
  async #sampleNetwork() {
    let counters = await netCounters(this.platform);
    if (!counters) {
      return { available: false, up: 0, down: 0, upTotal: 0, downTotal: 0 };
    }

    let previous = this.netPrev;
    if (!previous) {
      // 首次采样：等一小段再读一次，拿到真实速率而不是 0。
      await sleep(180);
      previous = { ...counters, at: Date.now() - 180 };
      counters = (await netCounters(this.platform)) || counters;
    }
    this.netPrev = { ...counters, at: Date.now() };

    const seconds = Math.max(0.2, (this.netPrev.at - previous.at) / 1000);
    return {
      available: true,
      up: Math.max(0, (counters.sent - previous.sent) / seconds),
      down: Math.max(0, (counters.received - previous.received) / seconds),
      upTotal: counters.sent,
      downTotal: counters.received,
    };
  }
}
