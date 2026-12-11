/**
 * MiniMax Code 采集器。
 * 源：~/.minimax/v2/sqlite/runtime-state.sqlite（运行时状态库，含会话状态与后台任务）。
 */
import { RuntimeStore, defaultDataDir } from '../runtime-store.js';
import { activityStatus, summarizeTool } from './common.js';
import { TOOL_BY_ID } from './tools.js';

const TOOL = TOOL_BY_ID.get('minimax-code');

export function createMinimaxCollector(dataDir = defaultDataDir()) {
  const store = new RuntimeStore(dataDir);

  return {
    id: 'minimax-code',
    label: TOOL.label,
    accent: TOOL.accent,
    store,

    async collect(now = Date.now()) {
      const snapshot = store.snapshot(now);
      const activities = [];

      for (const session of snapshot.sessions) {
        const lastActivityAt = session.updatedAt ?? session.createdAt ?? null;
        const { status, statusLabel } = activityStatus(lastActivityAt, now);
        const runningTasks = (snapshot.tasks.items || []).filter(
          (task) => task.running && task.sessionId === session.id,
        ).length;

        activities.push({
          key: `minimax-code:${session.id}`,
          tool: 'minimax-code',
          toolLabel: TOOL.label,
          kind: 'session',
          nativeId: session.id,
          title: session.title || '未命名会话',
          summary: session.lastMessage?.snippet || '',
          workspace: session.workspace,
          status: session.running ? 'running' : status,
          statusLabel: session.running ? '运行中' : statusLabel,
          startedAt: session.createdAt,
          lastActivityAt,
          messageCount: session.messageCount,
          agent: session.agent,
          sessionKind: session.kind,
          parentId: session.parentId || null,
          depth: session.depth || 0,
          runningTasks,
          runtime: session.runtime,
          error: session.error || '',
        });
      }

      const tools = activities.length
        ? [summarizeTool('minimax-code', TOOL.label, TOOL.accent, TOOL.kind, activities)]
        : [];
      return { activities, tools };
    },

    async messages(nativeId, limit = 120) {
      const result = store.messages(nativeId, limit);
      return (result.messages || []).map((message) => ({
        role: message.role,
        at: message.at,
        text: message.content,
        thinking: message.thinking,
        tools: (message.toolCalls || []).map((call) => call.name),
      }));
    },
  };
}
