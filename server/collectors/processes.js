/**
 * 进程采集器：识别此刻正在运行的 AI 工具进程。
 *
 * 这是覆盖面最广的一层——不管工具把会话存成什么格式，
 * 只要进程在跑就能看到它在消耗资源。
 *
 * 性能：Windows 下不再每轮拉起新的 powershell.exe（冷启动 + Defender 扫描
 * 每次约 300ms），而是保持一个常驻子进程，通过 stdin 触发扫描、
 * stdout 用结束标记分隔结果，单次扫描降到 30–50ms。
 * 常驻进程异常退出会自动重拉，连续失败则退回一次性 execFile。
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

import { matchTool, OTHER_AI_TOOL, TOOL_BY_ID } from './tools.js';

const execFileAsync = promisify(execFile);

/** 进程轮询间隔：进程状态变化慢，没必要每秒全量扫描。 */
const REFRESH_MS = 2500;
/** 常驻扫描超时：超过就杀掉重拉，避免卡死。 */
const SCAN_TIMEOUT = 8000;
/** 连续失败多少次后退回一次性执行。 */
const MAX_WORKER_FAILURES = 2;

const END_MARKER = '<<<AGENTPULSE-END>>>';

/** 真正的进程枚举体，常驻与一次性两条路径共用。 */
const PS_SCAN_BODY = `Get-CimInstance Win32_Process | ForEach-Object {
  $c = $_.CommandLine
  if ($null -eq $c) { $c = '' }
  $c = ($c -replace "[\\r\\n\\t]", ' ')
  $ws = 0
  if ($_.WorkingSetSize) { $ws = [int64]($_.WorkingSetSize / 1MB) }
  $ct = ''
  if ($_.CreationDate) { $ct = $_.CreationDate.ToString('o') }
  "$($_.ProcessId)|$($_.Name)|$ws|$ct|$c"
}`;

const PS_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'QUIT') { break }
  ${PS_SCAN_BODY}
  Write-Output '${END_MARKER}'
}
`;

/** 一次性执行的脚本（不需要 stdin 循环）。 */
const PS_ONESHOT_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
${PS_SCAN_BODY}
`;

function parseLines(stdout) {
  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length < 4) continue;
    const pid = Number(parts[0]);
    if (!Number.isFinite(pid)) continue;
    out.push({
      pid,
      name: parts[1] || '',
      memoryMb: Number(parts[2]) || 0,
      startedAt: parts[3] ? Date.parse(parts[3]) : null,
      cmdline: parts.slice(4).join('|'),
    });
  }
  return out;
}

/** 解析 `ps -eo pid=,rss=,comm=,args=` 的输出（macOS / Linux）。 */
export function parsePsOutput(stdout) {
  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isFinite(pid)) continue;
    out.push({
      pid,
      name: match[3] || '',
      memoryMb: Math.round((Number(match[2]) || 0) / 1024),
      startedAt: null,
      cmdline: match[4] || '',
    });
  }
  return out;
}

/** 把脚本编码成 PowerShell 的 -EncodedCommand 形式（UTF-16LE base64）。 */
function encodeCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export class ProcessCollector {
  #cache = { at: 0, processes: [] };
  #selfPid = process.pid;
  #worker = null;
  #workerBuffer = '';
  #workerFailures = 0;
  #pending = null;
  /** 磁盘快照路径；null 表示不落盘。 */
  #snapshotFile = null;
  /** 已有一次刷新在跑（预热 / 首次扫描），期间直接用旧数据应答。 */
  #refreshing = null;

  /**
   * 指定磁盘快照文件，并立刻载入上次的扫描结果。
   *
   * PowerShell 冷启动要 2.6 秒，而进程状态本身变化慢，
   * 所以服务重启后先用磁盘快照渲染首屏，后台再刷新成真实数据。
   */
  enableSnapshot(file) {
    this.#snapshotFile = file;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.processes) && parsed.processes.length) {
        // at 设为 0：下次 collect 会认为缓存已过期并触发后台刷新
        this.#cache = { at: 0, processes: parsed.processes };
        return true;
      }
    } catch {
      /* 首次运行没有快照 */
    }
    return false;
  }

  #saveSnapshot(processes) {
    if (!this.#snapshotFile || !processes.length) return;
    try {
      fs.mkdirSync(path.dirname(this.#snapshotFile), { recursive: true });
      fs.writeFileSync(
        this.#snapshotFile,
        JSON.stringify({ at: Date.now(), processes }),
        'utf8',
      );
    } catch {
      /* 写不进去不影响使用 */
    }
  }

  /**
   * 预热：把常驻 PowerShell 拉起来并完成第一次扫描。
   *
   * 服务启动时调用，让 2.6 秒的冷启动发生在"还没人请求"的时候。
   */
  warmup() {
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = this.#scan()
      .then((processes) => {
        if (processes.length) {
          this.#cache = { at: Date.now(), processes };
          this.#saveSnapshot(processes);
        }
        return processes;
      })
      .catch(() => [])
      .finally(() => {
        this.#refreshing = null;
      });
    return this.#refreshing;
  }

  /**
   * 常驻 PowerShell：一次启动，多轮扫描复用。
   *
   * 必须用 -EncodedCommand 而不是 `-Command -`：后者按行解析 stdin，
   * 多行的 while 块会被当成不完整语句，循环根本进不去。
   */
  #ensureWorker() {
    if (this.#worker && !this.#worker.killed) return this.#worker;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-EncodedCommand', encodeCommand(PS_SCRIPT)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onWorkerData(chunk));
    child.stderr.resume();
    child.on('exit', () => {
      if (this.#worker === child) this.#worker = null;
      this.#failPending(new Error('powershell 常驻进程退出'));
    });
    child.on('error', () => {
      if (this.#worker === child) this.#worker = null;
      this.#failPending(new Error('powershell 常驻进程启动失败'));
    });
    child.stdin.write('');
    this.#worker = child;
    this.#workerBuffer = '';
    return child;
  }

  #onWorkerData(chunk) {
    this.#workerBuffer += chunk;
    const index = this.#workerBuffer.indexOf(END_MARKER);
    if (index === -1) {
      // 防御：缓冲异常增长时丢弃，避免内存泄漏
      if (this.#workerBuffer.length > 48 * 1024 * 1024) this.#workerBuffer = '';
      return;
    }
    const payload = this.#workerBuffer.slice(0, index);
    this.#workerBuffer = this.#workerBuffer.slice(index + END_MARKER.length);
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(parseLines(payload));
    }
  }

  #failPending(error) {
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  #scanPersistent() {
    const child = this.#ensureWorker();
    return new Promise((resolve, reject) => {
      if (this.#pending) {
        // 上一轮还没回，直接放弃本次，由超时兜底
        reject(new Error('上一轮扫描尚未完成'));
        return;
      }
      const timer = setTimeout(() => {
        this.#pending = null;
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        this.#worker = null;
        reject(new Error('扫描超时'));
      }, SCAN_TIMEOUT);
      this.#pending = { resolve, reject, timer };
      try {
        child.stdin.write('SCAN\n');
      } catch (error) {
        this.#failPending(error);
      }
    });
  }

  /** 一次性执行（回退路径）。 */
  async #scanOneShot() {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_ONESHOT_SCRIPT],
      { windowsHide: true, timeout: 15000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
    );
    return parseLines(stdout);
  }

  /** 非 Windows：用 ps 一次性取全量进程。 */
  async #scanPosix() {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,rss=,comm=,args='], {
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    });
    return parsePsOutput(stdout);
  }

  async #scan() {
    if (process.platform !== 'win32') {
      try {
        return await this.#scanPosix();
      } catch {
        return [];
      }
    }
    if (this.#workerFailures < MAX_WORKER_FAILURES) {
      try {
        const result = await this.#scanPersistent();
        this.#workerFailures = 0;
        return result;
      } catch {
        this.#workerFailures += 1;
      }
    }
    try {
      return await this.#scanOneShot();
    } catch {
      return [];
    }
  }

  /**
   * 返回最近一次扫描结果。
   *
   * 缓存过期时不阻塞：先把手头的数据（磁盘快照或上一轮结果）交出去，
   * 真正的扫描放到后台跑，跑完通过下一次请求或 SSE 广播生效。
   * 只有"既无内存数据也无磁盘快照"时才会等待。
   */
  async collect() {
    const now = Date.now();
    if (now - this.#cache.at > REFRESH_MS && !this.#refreshing) {
      this.#refreshing = this.#scan()
        .then((processes) => {
          if (processes.length) {
            this.#cache = { at: Date.now(), processes };
            this.#saveSnapshot(processes);
          }
          return processes;
        })
        .catch(() => this.#cache.processes)
        .finally(() => {
          this.#refreshing = null;
        });
    }
    // 有可用数据就立刻返回，不等后台刷新
    if (this.#cache.processes.length) return this.#cache.processes;
    if (this.#refreshing) {
      await this.#refreshing;
      return this.#cache.processes;
    }
    return this.#cache.processes;
  }

  /** 关闭常驻子进程（服务退出时调用）。 */
  close() {
    const child = this.#worker;
    this.#worker = null;
    if (!child) return;
    try {
      child.stdin.write('QUIT\n');
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  /**
   * 将进程列表折算为「工具进程」活动项。
   * @returns {{activities: Array, tools: Array}}
   */
  async collectActivities() {
    const processes = await this.collect();
    const byTool = new Map();

    for (const proc of processes) {
      if (proc.pid === this.#selfPid) continue;
      // 过滤掉明显属于本服务自身的 PowerShell 调用。
      if (/powershell\.exe/i.test(proc.name) && /Get-CimInstance/.test(proc.cmdline)) continue;

      const toolId = matchTool(proc);
      if (!toolId) continue;
      const tool = TOOL_BY_ID.get(toolId) ?? OTHER_AI_TOOL;

      // Electron 应用会有大量子进程，按主进程（无 --type=）计数即可。
      const isHelper = /--type=(renderer|gpu-process|utility|crashpad-handler)/.test(proc.cmdline);
      const bucket = byTool.get(toolId) ?? { tool, processes: [] };
      bucket.processes.push({ ...proc, isHelper });
      byTool.set(toolId, bucket);
    }

    const activities = [];
    const tools = [];

    for (const [toolId, bucket] of byTool) {
      const { tool, processes } = bucket;
      const main = processes.find((proc) => !proc.isHelper) ?? processes[0];
      const memoryMb = processes.reduce((sum, proc) => sum + (proc.memoryMb || 0), 0);
      const startedAt = processes
        .map((proc) => proc.startedAt)
        .filter(Boolean)
        .sort((a, b) => a - b)[0] ?? null;

      const cmdline = main.cmdline || '';
      const shortCmd =
        cmdline.length > 180 ? `${cmdline.slice(0, 180)}…` : cmdline || main.name;

      activities.push({
        key: `process:${toolId}:${main.pid}`,
        tool: toolId,
        toolLabel: tool.label,
        kind: 'process',
        nativeId: String(main.pid),
        title: `${tool.label} 进程`,
        summary: shortCmd,
        workspace: extractWorkspace(cmdline),
        status: 'running',
        statusLabel: '运行中',
        startedAt,
        lastActivityAt: Date.now(),
        messageCount: null,
        pid: main.pid,
        processName: main.name,
        memoryMb,
        processCount: processes.length,
        helperCount: processes.filter((proc) => proc.isHelper).length,
        cmdline: cmdline,
      });

      tools.push({
        id: toolId,
        label: tool.label,
        short: tool.short ?? tool.label,
        kind: tool.kind,
        accent: tool.accent,
        running: true,
        processCount: processes.length,
        sessionCount: 0,
        runningSessionCount: 0,
        memoryMb,
        startedAt,
        activityAt: startedAt,
      });
    }

    return { activities, tools };
  }
}

function extractWorkspace(cmdline) {
  const match = cmdline.match(/(?:--cwd|--workspace|--workdir|--directory)[= ]"?([^"\s]+)"?/i);
  if (match) return match[1];
  const posix = cmdline.match(/(?:^|\s)(\/[\w./-]{3,})/);
  if (posix) return posix[1];
  const win = cmdline.match(/(?:^|\s)([A-Za-z]:\\[^\s"]*)/);
  return win ? win[1] : '';
}
