/**
 * 采集器公共工具。
 */
import { DatabaseSync } from 'node:sqlite';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { listJsonlSessions } from './claude-style.js';

/**
 * 依据最近活动时间判定会话状态。
 * 阈值：60 秒内 = 运行中，10 分钟内 = 活跃，24 小时内 = 空闲，更久 = 历史。
 */
export function activityStatus(lastActivityAt, now = Date.now()) {
  if (!lastActivityAt) return { status: 'unknown', statusLabel: '未知' };
  const age = now - lastActivityAt;
  if (age < 60_000) return { status: 'running', statusLabel: '运行中' };
  if (age < 10 * 60_000) return { status: 'active', statusLabel: '活跃' };
  if (age < 24 * 3600_000) return { status: 'idle', statusLabel: '空闲' };
  return { status: 'stale', statusLabel: '历史' };
}

/** 打开只读 SQLite；失败返回 null（源不存在或被占用）。 */
export function openReadonly(file) {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

/** 反解 Claude Code / CodeBuddy 的目录名编码（仅作 cwd 兜底）。 */
export function decodeProjectDir(dirName) {
  if (!dirName) return '';
  // Windows：C--Users-foo  →  C:\Users\foo；POSIX：-home-user → /home/user
  const win = dirName.match(/^([A-Za-z])--(.*)$/);
  if (win) return `${win[1]}:\\${win[2].replace(/-/g, '\\')}`;
  if (dirName.startsWith('-')) return `/${dirName.slice(1).replace(/-/g, '/')}`;
  return dirName;
}

/** sessionId → 文件路径 的缓存，避免每次读消息都全目录遍历。 */
const sessionFileCache = new Map();

/**
 * 定位某个会话对应的 JSONL 文件。
 *
 * 先按缓存的路径直接 stat（命中率极高），失败才回退到目录遍历。
 * @returns {Promise<{file: string, stat: import('node:fs').Stats}|null>}
 */
export async function locateSession(root, nativeId) {
  const cached = sessionFileCache.get(nativeId);
  if (cached) {
    try {
      const stat = await fsp.stat(cached);
      if (stat.isFile()) return { file: cached, stat };
    } catch {
      /* 文件被清理了，回退遍历 */
    }
    sessionFileCache.delete(nativeId);
  }

  const files = await listJsonlSessions(root);
  for (const item of files) {
    sessionFileCache.set(path.basename(item.file, '.jsonl'), item.file);
  }
  const hit = files.find(({ file }) => path.basename(file, '.jsonl') === nativeId);
  return hit || null;
}

/** 统计工具维度：会话数、运行中会话数、最近活动时间。 */export function summarizeTool(toolId, toolLabel, accent, kind, activities) {
  const own = activities.filter((item) => item.tool === toolId);
  const running = own.filter((item) => item.status === 'running');
  const activityAt = own.reduce((max, item) => Math.max(max, item.lastActivityAt ?? 0), 0);
  const processes = own.filter((item) => item.kind === 'process');
  return {
    id: toolId,
    label: toolLabel,
    short: toolLabel,
    kind,
    accent,
    running: running.length > 0,
    processCount: processes.reduce((sum, item) => sum + (item.processCount ?? 0), 0),
    sessionCount: own.filter((item) => item.kind === 'session').length,
    runningSessionCount: running.filter((item) => item.kind === 'session').length,
    memoryMb: processes.reduce((sum, item) => sum + (item.memoryMb ?? 0), 0),
    activityAt: activityAt || null,
  };
}
