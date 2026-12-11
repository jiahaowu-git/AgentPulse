/**
 * Codex CLI 采集器。
 * 源：~/.codex/state_5.sqlite 的 threads 表（含 rollout 路径、标题、工作目录）。
 */
import os from 'node:os';
import path from 'node:path';

import { activityStatus, openReadonly, summarizeTool } from './common.js';
import { TOOL_BY_ID } from './tools.js';

const TOOL = TOOL_BY_ID.get('codex');
const DB_FILE = path.join(os.homedir(), '.codex', 'state_5.sqlite');

export const codexCollector = {
  id: 'codex',
  label: TOOL.label,
  accent: TOOL.accent,

  async collect(now = Date.now()) {
    const activities = [];
    const db = openReadonly(DB_FILE);
    if (!db) return { activities, tools: [] };

    try {
      const rows = db
        .prepare(
          `SELECT id, title, cwd, created_at, updated_at, created_at_ms, updated_at_ms,
                  archived, source, thread_source, agent_role, agent_nickname, model,
                  tokens_used, first_user_message, rollout_path
           FROM threads
           ORDER BY updated_at DESC
           LIMIT 200`,
        )
        .all();

      for (const row of rows) {
        const lastActivityAt = row.updated_at_ms ?? row.updated_at ?? null;
        const { status, statusLabel } = activityStatus(lastActivityAt, now);
        activities.push({
          key: `codex:${row.id}`,
          tool: 'codex',
          toolLabel: TOOL.label,
          kind: 'session',
          nativeId: row.id,
          title: row.title || row.first_user_message?.slice(0, 120) || '未命名会话',
          summary: row.first_user_message?.slice(0, 160) || '',
          workspace: row.cwd ?? '',
          status,
          statusLabel,
          startedAt: row.created_at_ms ?? row.created_at ?? null,
          lastActivityAt,
          messageCount: null,
          model: row.model ?? '',
          agentRole: row.agent_role ?? '',
          tokensUsed: row.tokens_used ?? null,
          archived: Boolean(row.archived),
        });
      }
    } catch {
      /* 表结构变化时忽略 */
    } finally {
      db.close();
    }

    const tools = activities.length
      ? [summarizeTool('codex', TOOL.label, TOOL.accent, TOOL.kind, activities)]
      : [];
    return { activities, tools };
  },

  async messages() {
    // Codex 的对话正文在 rollout jsonl 中，这里只返回线程摘要。
    return [];
  },
};
