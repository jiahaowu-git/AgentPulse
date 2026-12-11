/**
 * Google Antigravity 采集器。
 *
 * 源：~/.gemini/antigravity/conversation_summaries.db
 *
 * 注意：Antigravity 把状态写在 `.gemini/antigravity/` 下，但它是独立的 IDE，
 * 不是 Gemini CLI。两者共用 `.gemini` 目录只是历史原因。
 */
import os from 'node:os';
import path from 'node:path';

import { activityStatus, openReadonly, summarizeTool } from './common.js';
import { TOOL_BY_ID } from './tools.js';

const TOOL = TOOL_BY_ID.get('antigravity');
const DB_FILE = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'conversation_summaries.db',
);

function toMillis(value) {
  if (!value) return null;
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  // SQLite datetime 可能是 "2026-12-02 14:44:29"（UTC）
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const fallback = Date.parse(normalized);
  return Number.isFinite(fallback) ? fallback : null;
}

export const antigravityCollector = {
  id: 'antigravity',
  label: TOOL.label,
  accent: TOOL.accent,

  async collect(now = Date.now()) {
    const activities = [];
    const db = openReadonly(DB_FILE);
    if (!db) return { activities, tools: [] };

    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  status, source, agent_name, workspace_uris, last_user_input_time,
                  parent_conversation_id, nesting_depth, not_fully_idle, killed
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT 200`,
        )
        .all();

      for (const row of rows) {
        const lastActivityAt =
          toMillis(row.last_modified_time) ?? toMillis(row.last_user_input_time);
        const { status, statusLabel } = activityStatus(lastActivityAt, now);
        let workspace = '';
        try {
          const parsed = JSON.parse(row.workspace_uris ?? '[]');
          if (Array.isArray(parsed) && parsed.length) workspace = parsed[0];
        } catch {
          workspace = row.workspace_uris ?? '';
        }
        activities.push({
          key: `antigravity:${row.conversation_id}`,
          tool: 'antigravity',
          toolLabel: TOOL.label,
          kind: 'session',
          nativeId: row.conversation_id,
          title: row.title || '未命名对话',
          summary: row.preview || '',
          workspace,
          status,
          statusLabel,
          startedAt: toMillis(row.last_user_input_time),
          lastActivityAt,
          messageCount: row.step_count ?? null,
          agentName: row.agent_name ?? '',
          parentId: row.parent_conversation_id ?? null,
          depth: row.nesting_depth ?? 0,
          killed: Boolean(row.killed),
        });
      }
    } catch {
      /* 表结构变化时忽略 */
    } finally {
      db.close();
    }

    const tools = activities.length
      ? [summarizeTool('antigravity', TOOL.label, TOOL.accent, TOOL.kind, activities)]
      : [];
    return { activities, tools };
  },

  async messages() {
    return [];
  },
};
