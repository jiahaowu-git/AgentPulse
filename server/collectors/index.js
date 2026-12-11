/**
 * 采集器编排：把各工具的会话与进程统一成一份"活动"视图。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeCodeCollector } from './claude-code.js';
import { codebuddyCollector } from './codebuddy.js';
import { codexCollector } from './codex.js';
import { antigravityCollector } from './antigravity.js';
import { createMinimaxCollector } from './minimax.js';
import { ProcessCollector } from './processes.js';
import { OTHER_AI_TOOL, TOOLS, TOOL_BY_ID, TOOL_STATE_DIRS } from './tools.js';
import { defaultDataDir } from '../runtime-store.js';

const HOME = os.homedir();

function isInstalled(toolId) {
  const dirs = TOOL_STATE_DIRS[toolId];
  if (!dirs) return false;
  return dirs.some((rel) => {
    try {
      return fs.existsSync(path.join(HOME, rel));
    } catch {
      return false;
    }
  });
}

export class ActivityHub {
  constructor({ dataDir } = {}) {
    this.processes = new ProcessCollector();
    this.collectors = [
      createMinimaxCollector(dataDir),
      claudeCodeCollector,
      codebuddyCollector,
      codexCollector,
      antigravityCollector,
    ];
    this.byId = new Map(this.collectors.map((collector) => [collector.id, collector]));

    // 进程快照落盘：重启后先用上次结果渲染首屏，不必等 PowerShell 冷启动
    const base = dataDir || defaultDataDir();
    this.processes.enableSnapshot(path.join(base, 'ai-agent-board', 'process-snapshot.json'));
  }

  /**
   * 预热：把进程扫描与各会话采集器都跑一遍。
   *
   * 进程扫描的 PowerShell 冷启动约 2.6 秒、会话层首次扫 JSONL 目录约 0.3 秒，
   * 放到服务启动时并行跑，首次请求就不必等它们。
   */
  warmup() {
    this.processes.warmup();
    const now = Date.now();
    for (const collector of this.collectors) {
      try {
        collector.collect?.(now)?.catch?.(() => {});
      } catch {
        /* 单个采集器失败不影响其他 */
      }
    }
  }

  /** 采集全部来源，产出统一的活动列表与工具列表。 */
  async collect(now = Date.now()) {
    const results = await Promise.allSettled([
      this.processes.collectActivities(),
      ...this.collectors.map((collector) => collector.collect(now)),
    ]);

    const activities = [];
    const toolMap = new Map();

    const mergeTool = (tool) => {
      const existing = toolMap.get(tool.id);
      if (!existing) {
        toolMap.set(tool.id, { ...tool });
        return;
      }
      existing.processCount = (existing.processCount ?? 0) + (tool.processCount ?? 0);
      existing.sessionCount = (existing.sessionCount ?? 0) + (tool.sessionCount ?? 0);
      existing.runningSessionCount =
        (existing.runningSessionCount ?? 0) + (tool.runningSessionCount ?? 0);
      existing.memoryMb = (existing.memoryMb ?? 0) + (tool.memoryMb ?? 0);
      existing.running = existing.running || Boolean(tool.running);
      existing.activityAt = Math.max(existing.activityAt ?? 0, tool.activityAt ?? 0) || null;
    };

    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const { activities: items = [], tools = [] } = result.value ?? {};
      activities.push(...items);
      for (const tool of tools) mergeTool(tool);
    }

    // 补上"已安装但当前无活动"的工具，避免用户以为工具不存在。
    for (const tool of TOOLS) {
      if (toolMap.has(tool.id)) continue;
      if (!isInstalled(tool.id)) continue;
      toolMap.set(tool.id, {
        id: tool.id,
        label: tool.label,
        short: tool.short ?? tool.label,
        kind: tool.kind,
        accent: tool.accent,
        running: false,
        processCount: 0,
        sessionCount: 0,
        runningSessionCount: 0,
        memoryMb: 0,
        activityAt: null,
        installed: true,
      });
    }

    // 工具维度状态：以"会话活跃度"为主，"进程在线"兜底。
    // running > active > idle > stale > unknown，进程在线至少算 active。
    const toolStatusRank = { running: 5, active: 4, idle: 3, stale: 2, unknown: 1 };
    const sessionStatus = new Map();
    const liveProcessTools = new Set();
    for (const item of activities) {
      if (item.kind === 'process') {
        liveProcessTools.add(item.tool);
        continue;
      }
      const rank = toolStatusRank[item.status] ?? 1;
      const current = sessionStatus.get(item.tool);
      if (!current || rank > toolStatusRank[current]) sessionStatus.set(item.tool, item.status);
    }

    const tools = [...toolMap.values()]
      .map((tool) => {
        let status = sessionStatus.get(tool.id) ?? 'unknown';
        if (liveProcessTools.has(tool.id) && toolStatusRank[status] < toolStatusRank.active) {
          status = 'active';
        }
        return { ...tool, status };
      })
      .sort(
        (a, b) =>
          toolStatusRank[b.status] - toolStatusRank[a.status] ||
          Number(b.running) - Number(a.running) ||
          (b.activityAt ?? 0) - (a.activityAt ?? 0) ||
          a.label.localeCompare(b.label),
      );

    const statusRank = { running: 0, active: 1, unknown: 2, idle: 3, stale: 4 };
    activities.sort(
      (a, b) =>
        (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9) ||
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0),
    );

    const runningSessions = activities.filter(
      (item) => item.kind === 'session' && item.status === 'running',
    ).length;
    const runningProcesses = activities.filter((item) => item.kind === 'process').length;

    return {
      ok: true,
      generatedAt: now,
      activities,
      tools,
      stats: {
        tools: tools.length,
        activeTools: tools.filter((tool) => tool.running).length,
        runningSessions,
        activeSessions: activities.filter(
          (item) => item.kind === 'session' && item.status === 'active',
        ).length,
        totalSessions: activities.filter((item) => item.kind === 'session').length,
        runningProcesses,
        memoryMb: tools.reduce((sum, tool) => sum + (tool.memoryMb ?? 0), 0),
      },
    };
  }

  /** 取某个工具某条活动的消息明细。 */
  async messages(toolId, nativeId, limit = 120) {
    const collector = this.byId.get(toolId);
    if (!collector?.messages) return [];
    try {
      return await collector.messages(nativeId, limit);
    } catch {
      return [];
    }
  }

  /** 释放采集层持有的资源（常驻子进程 / SQLite 连接）。 */
  close() {
    try {
      this.processes.close?.();
    } catch {
      /* ignore */
    }
    for (const collector of this.collectors) {
      try {
        collector.close?.();
      } catch {
        /* ignore */
      }
    }
  }
}

export { OTHER_AI_TOOL, TOOL_BY_ID };
