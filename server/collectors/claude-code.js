/**
 * Claude Code 会话采集器。
 * 源：~/.claude/projects/<路径编码>/<sessionId>.jsonl
 */
import os from 'node:os';
import path from 'node:path';

import { listJsonlSessions, parseSessionFile } from './claude-style.js';
import { activityStatus, decodeProjectDir, locateSession, summarizeTool } from './common.js';
import { TOOL_BY_ID } from './tools.js';

const TOOL = TOOL_BY_ID.get('claude-code');
const SESSIONS_ROOT = path.join(os.homedir(), '.claude', 'projects');

export const claudeCodeCollector = {
  id: 'claude-code',
  label: TOOL.label,
  accent: TOOL.accent,

  async collect(now = Date.now()) {
    const activities = [];
    const files = await listJsonlSessions(SESSIONS_ROOT);

    for (const { file, stat } of files) {
      const sessionId = path.basename(file, '.jsonl');
      const projectDir = path.basename(path.dirname(file));
      let parsed;
      try {
        parsed = await parseSessionFile(file, stat);
      } catch {
        continue;
      }

      const lastActivityAt = stat.mtimeMs || parsed.lastAt || null;
      const { status, statusLabel } = activityStatus(lastActivityAt, now);

      activities.push({
        key: `claude-code:${sessionId}`,
        tool: 'claude-code',
        toolLabel: TOOL.label,
        kind: 'session',
        nativeId: sessionId,
        title: parsed.title || `Claude Code 会话 ${sessionId.slice(0, 8)}`,
        summary: parsed.lastAction || parsed.title || '',
        workspace: parsed.cwd || decodeProjectDir(projectDir),
        status,
        statusLabel,
        startedAt: parsed.messages[0]?.at ?? stat.birthtimeMs ?? null,
        lastActivityAt,
        messageCount: parsed.messageCount,
        filePath: file,
        cwd: parsed.cwd,
      });
    }

    const tools = activities.length
      ? [summarizeTool('claude-code', TOOL.label, TOOL.accent, TOOL.kind, activities)]
      : [];

    return { activities, tools };
  },

  async messages(nativeId, limit = 120) {
    const target = await locateSession(SESSIONS_ROOT, nativeId);
    if (!target) return [];
    try {
      const parsed = await parseSessionFile(target.file, target.stat);
      return parsed.messages.slice(-limit);
    } catch {
      return [];
    }
  },
};
