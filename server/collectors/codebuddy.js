/**
 * CodeBuddy 采集器。
 *
 * 两个来源合并：
 *   1. ~/.codebuddy/projects/<路径编码>/<sessionId>.jsonl  （CLI 形态，ACP 事件流）
 *   2. ~/.codebuddy/codebuddy.db 的 conversations 表       （结构化，含标题与状态）
 */
import os from 'node:os';
import path from 'node:path';

import { listJsonlSessions } from './claude-style.js';
import { parseCodeBuddySession } from './codebuddy-style.js';
import { activityStatus, decodeProjectDir, locateSession, openReadonly, summarizeTool } from './common.js';
import { TOOL_BY_ID } from './tools.js';

const TOOL = TOOL_BY_ID.get('codebuddy');
const HOME = os.homedir();
const PROJECTS_ROOT = path.join(HOME, '.codebuddy', 'projects');
const DB_FILE = path.join(HOME, '.codebuddy', 'codebuddy.db');

export const codebuddyCollector = {
  id: 'codebuddy',
  label: TOOL.label,
  accent: TOOL.accent,

  async collect(now = Date.now()) {
    const activities = [];
    // 数据库条目在结果数组中的下标；JSONL 解析出更完整信息时用于覆盖。
    const dbIndex = new Map();

    // --- 结构化会话库 ---
    const db = openReadonly(DB_FILE);
    if (db) {
      try {
        const rows = db
          .prepare(
            `SELECT id, title, custom_title, workspace, workspace_display_name,
                    type, status, created_at, last_message_at, archived_at,
                    deleted_at, runtime_provider
             FROM conversations
             WHERE deleted_at IS NULL
             ORDER BY last_message_at DESC
             LIMIT 200`,
          )
          .all();

        for (const row of rows) {
          const lastActivityAt = row.last_message_at ?? row.created_at ?? null;
          const { status, statusLabel } = activityStatus(lastActivityAt, now);
          const title = row.custom_title || row.title || '未命名会话';
          dbIndex.set(row.id, activities.length);
          activities.push({
            key: `codebuddy:${row.id}`,
            tool: 'codebuddy',
            toolLabel: TOOL.label,
            kind: 'session',
            nativeId: row.id,
            title,
            summary: row.workspace_display_name
              ? `工作区 ${row.workspace_display_name}`
              : title,
            workspace: row.workspace ?? '',
            status,
            statusLabel,
            startedAt: row.created_at ?? null,
            lastActivityAt,
            messageCount: null,
            dbStatus: row.status ?? '',
            provider: row.runtime_provider ?? '',
            archived: Boolean(row.archived_at),
          });
        }
      } catch {
        /* 表结构变化时忽略 */
      } finally {
        db.close();
      }
    }

    // --- JSONL 会话（CLI 形态）：信息更全，覆盖同 id 的数据库条目 ---
    const files = await listJsonlSessions(PROJECTS_ROOT);
    for (const { file, stat } of files) {
      const sessionId = path.basename(file, '.jsonl');
      const projectDir = path.basename(path.dirname(file));
      let parsed;
      try {
        parsed = await parseCodeBuddySession(file, stat);
      } catch {
        continue;
      }
      // 超大文件计数可能失败，但只要有标题或最近动作就不该丢掉整个会话
      if (!parsed.messageCount && !parsed.title && !parsed.lastAction) continue;

      const lastActivityAt = stat.mtimeMs || parsed.lastAt || null;
      const { status, statusLabel } = activityStatus(lastActivityAt, now);
      const richer = {
        key: `codebuddy:${sessionId}`,
        tool: 'codebuddy',
        toolLabel: TOOL.label,
        kind: 'session',
        nativeId: sessionId,
        title: parsed.title || `CodeBuddy 会话 ${sessionId.slice(0, 8)}`,
        summary: parsed.lastAction || '',
        workspace: parsed.cwd || decodeProjectDir(projectDir),
        status,
        statusLabel,
        startedAt: parsed.lastAt || stat.birthtimeMs || null,
        lastActivityAt,
        messageCount: parsed.messageCount,
        model: parsed.model,
        filePath: file,
        cwd: parsed.cwd,
      };

      const existing = dbIndex.get(sessionId);
      if (existing !== undefined) {
        activities[existing] = { ...activities[existing], ...richer, archived: activities[existing].archived };
      } else {
        activities.push(richer);
      }
    }

    const tools = activities.length
      ? [summarizeTool('codebuddy', TOOL.label, TOOL.accent, TOOL.kind, activities)]
      : [];

    return { activities, tools };
  },

  async messages(nativeId, limit = 120) {
    // 正文在同名 JSONL 中；runtime_session_id 可能指向另一个 id。
    const db = openReadonly(DB_FILE);
    let candidates = [nativeId];
    if (db) {
      try {
        const row = db
          .prepare('SELECT runtime_session_id FROM conversations WHERE id = ?')
          .get(nativeId);
        if (row?.runtime_session_id && row.runtime_session_id !== nativeId) {
          candidates.push(row.runtime_session_id);
        }
      } catch {
        /* ignore */
      } finally {
        db.close();
      }
    }

    for (const candidate of candidates) {
      const target = await locateSession(PROJECTS_ROOT, candidate);
      if (!target) continue;
      try {
        const parsed = await parseCodeBuddySession(target.file, target.stat);
        const messages = parsed.messages.slice(-limit);
        if (messages.length) return messages;
      } catch {
        /* 继续尝试下一个候选 */
      }
    }
    return [];
  },
};
