/**
 * 只读运行时数据层。
 *
 * 数据源：MiniMax Code 本地运行时的 SQLite 状态库
 *   <dataDir>/v2/sqlite/runtime-state.sqlite
 *
 * 该库以 WAL 模式运行，桌面端持续写入。此处以独立连接只读查询，
 * 不会干扰桌面端的读写（WAL 允许并发读）。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** 运行时会话处于"执行中"的状态集合。 */
const RUNNING_STATES = new Set([
  'started',
  'running',
  'busy',
  'working',
  'active',
  'streaming',
  'in_progress',
  'in-progress',
]);

const TERMINAL_STATES = new Set(['idle', 'completed', 'done', 'finished', 'stopped', 'cancelled', 'archived']);

export function defaultDataDir() {
  const fromEnv = process.env.MAVIS_DATA_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(homedir(), '.minimax');
}

export function resolveDbPath(dataDir) {
  return path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
}

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function truncate(text, max = 160) {
  if (typeof text !== 'string') return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 从消息 data_json 中提取可展示的正文摘要。 */
function extractSnippet(dataJson) {
  const record = safeParseJson(dataJson, {});
  if (!record) return '';
  const parts = [];
  if (typeof record.msg_content === 'string' && record.msg_content.trim()) {
    parts.push(record.msg_content.trim());
  } else if (typeof record.content === 'string' && record.content.trim()) {
    parts.push(record.content.trim());
  }
  const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
  if (!parts.length && toolCalls.length) {
    const names = toolCalls
      .map((call) => call?.tool_name || call?.name)
      .filter(Boolean)
      .slice(0, 3);
    if (names.length) parts.push(`调用 ${names.join('、')}`);
  }
  return truncate(parts.join(' '));
}

/**
 * 运行时状态读取器。
 *
 * 连接失效（数据库被替换、桌面端重建库）时自动重连，避免长时间运行的看板掉线。
 */
export class RuntimeStore {
  #db = null;
  #dbPath = '';
  #lastError = null;
  /** 会话原始行缓存：{ stamp, rows, messageStats, lastMessages }。 */
  #sessionCache = { stamp: '', rows: null, messageStats: null, lastMessages: null };
  /** 后台任务原始行缓存。 */
  #taskCache = { stamp: '', rows: null };

  constructor(dataDir = defaultDataDir()) {
    this.dataDir = dataDir;
    this.dbPath = resolveDbPath(dataDir);
  }

  get databasePath() {
    return this.dbPath;
  }

  get lastError() {
    return this.#lastError;
  }

  get connected() {
    return this.#db !== null;
  }

  #open() {
    if (this.#db) return this.#db;
    if (!existsSync(this.dbPath)) {
      throw new Error(`找不到运行时状态库：${this.dbPath}`);
    }
    // 首选只读连接；若 WAL 需要恢复（桌面端已退出且 -shm 失效），退回读写连接，
    // 避免因 SQLite 无法恢复日志而彻底打不开看板。
    try {
      this.#db = new DatabaseSync(this.dbPath, { readOnly: true });
    } catch {
      this.#db = new DatabaseSync(this.dbPath);
    }
    this.#lastError = null;
    return this.#db;
  }

  close() {
    try {
      this.#db?.close();
    } catch {
      /* 忽略关闭异常 */
    }
    this.#db = null;
  }

  /** 连接失效时丢弃旧句柄并重连。 */
  #reset() {
    this.close();
  }

  #query(sql, params = []) {
    const db = this.#open();
    try {
      return db.prepare(sql).all(...params);
    } catch (error) {
      // 语句或连接失效后，丢弃句柄，下次调用重新连接。
      this.#reset();
      throw error;
    }
  }

  /**
   * 生成看板快照：会话、Agent、后台任务的实时聚合结果。
   */
  snapshot(now = Date.now()) {
    try {
      const sessions = this.#readSessions(now);
      const tasks = this.#readTasks(now);
      const agents = this.#readAgents(sessions, tasks);
      return {
        ok: true,
        generatedAt: now,
        dataDir: this.dataDir,
        dbPath: this.dbPath,
        dbModifiedAt: this.#dbModifiedAt(),
        sessions,
        agents,
        tasks,
        stats: this.#readStats(sessions, tasks, agents),
      };
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        generatedAt: now,
        dataDir: this.dataDir,
        dbPath: this.dbPath,
        error: this.#lastError,
        sessions: [],
        agents: [],
        tasks: { running: 0, total: 0, items: [] },
        stats: { sessions: 0, runningSessions: 0, idleSessions: 0, agents: 0, runningTasks: 0, tasks: 0 },
      };
    }
  }

  #dbModifiedAt() {
    try {
      return statSync(this.dbPath).mtimeMs;
    } catch {
      return null;
    }
  }

  /**
   * 数据库指纹：主库与 -wal 的 (mtime, size)。
   *
   * 每次轮询都对 local_runtime_message_rows 做两次全表 GROUP BY 很贵；
   * 指纹没变说明这段时间没有写入，直接复用上次的原始行，
   * 只把依赖 `now` 的字段重新映射一遍。
   */
  #dbStamp() {
    const parts = [];
    for (const file of [this.dbPath, `${this.dbPath}-wal`]) {
      try {
        const info = statSync(file);
        parts.push(`${info.mtimeMs}:${info.size}`);
      } catch {
        parts.push('-');
      }
    }
    return parts.join('|');
  }

  /** 取原始会话行（带指纹缓存）。 */
  #rawSessions() {
    const stamp = this.#dbStamp();
    if (this.#sessionCache.stamp === stamp && this.#sessionCache.rows) {
      return this.#sessionCache;
    }

    const rows = this.#query(`
      SELECT session_id, agent_name, runtime, session_type, status, archived,
             visibility, session_kind, purpose, purpose_kind, parent_session_id,
             workspace_dir, project_workspace_dir, title, created_at_ms,
             updated_at_ms, error_message, error_code, record_json
      FROM local_runtime_sessions
    `);

    const messageStats = new Map();
    try {
      for (const row of this.#query(`
        SELECT session_id, COUNT(*) AS message_count, MAX(created_at_ms) AS last_at
        FROM local_runtime_message_rows
        GROUP BY session_id
      `)) {
        messageStats.set(row.session_id, row);
      }
    } catch {
      /* 消息表不可用时不影响会话主视图 */
    }

    const lastMessages = new Map();
    try {
      for (const row of this.#query(`
        SELECT session_id, role, created_at_ms, data_json
        FROM local_runtime_message_rows
        WHERE id IN (
          SELECT MAX(id) FROM local_runtime_message_rows GROUP BY session_id
        )
      `)) {
        lastMessages.set(row.session_id, row);
      }
    } catch {
      /* 同上 */
    }

    this.#sessionCache = { stamp, rows, messageStats, lastMessages };
    return this.#sessionCache;
  }

  #readSessions(now) {
    const { rows, messageStats, lastMessages } = this.#rawSessions();

    const raw = rows.map((row) => {
      const record = safeParseJson(row.record_json, {}) ?? {};
      const status = (row.status || record.status || 'unknown').toString();
      const createdAt = row.created_at_ms ?? record.createdAtMs ?? null;
      const updatedAt = row.updated_at_ms ?? record.updatedAtMs ?? null;
      const stat = messageStats.get(row.session_id);
      const last = lastMessages.get(row.session_id);
      const running = RUNNING_STATES.has(status.toLowerCase());

      return {
        id: row.session_id,
        agent: row.agent_name || record.agentName || 'unknown',
        title: (row.title || record.title || '').trim() || '未命名会话',
        status,
        running,
        state: running ? 'running' : TERMINAL_STATES.has(status.toLowerCase()) ? 'idle' : 'other',
        kind: row.session_kind || 'unknown',
        sessionType: row.session_type || '',
        runtime: row.runtime || record.runtime || '',
        purpose: row.purpose || row.purpose_kind || '',
        parentId: row.parent_session_id || null,
        workspace: row.workspace_dir || record.workspaceDir || '',
        project: row.project_workspace_dir || '',
        archived: Number(row.archived ?? 0) === 1,
        visibility: row.visibility || 'visible',
        createdAt,
        updatedAt,
        messageCount: stat?.message_count ?? 0,
        lastMessageAt: stat?.last_at ?? null,
        lastMessage: last
          ? {
              role: last.role || 'assistant',
              at: last.created_at_ms,
              snippet: extractSnippet(last.data_json),
            }
          : null,
        error: row.error_message || '',
        runningSince: running && updatedAt ? updatedAt : null,
        children: [],
        depth: 0,
      };
    });

    // 建立父子层级（task 子会话挂在父会话下）
    const byId = new Map(raw.map((item) => [item.id, item]));
    for (const item of raw) {
      if (item.parentId && byId.has(item.parentId)) {
        byId.get(item.parentId).children.push(item.id);
      }
    }
    const depthOf = (item, guard = 0) => {
      if (!item.parentId || !byId.has(item.parentId) || guard > 16) return 0;
      return 1 + depthOf(byId.get(item.parentId), guard + 1);
    };
    for (const item of raw) item.depth = depthOf(item);

    raw.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
    });
    return raw;
  }

  #readTasks(now) {
    // 任务表很小，但仍然按数据库指纹缓存，避免无写入时重复查询
    const stamp = this.#dbStamp();
    let rows;
    if (this.#taskCache.stamp === stamp && this.#taskCache.rows) {
      rows = this.#taskCache.rows;
    } else {
      try {
        rows = this.#query(`
          SELECT task_id, owner_session_id, kind, status, created_at_ms, updated_at_ms, ended_at_ms
          FROM local_runtime_background_tasks
          ORDER BY created_at_ms DESC
        `);
      } catch {
        return { running: 0, total: 0, items: [] };
      }
      this.#taskCache = { stamp, rows };
    }

    const items = rows.map((row) => ({
      id: row.task_id,
      sessionId: row.owner_session_id || '',
      kind: row.kind || 'task',
      status: row.status || 'unknown',
      running: row.status === 'running' || row.status === 'pending',
      createdAt: row.created_at_ms,
      updatedAt: row.updated_at_ms,
      endedAt: row.ended_at_ms,
      durationMs: row.ended_at_ms
        ? row.ended_at_ms - row.created_at_ms
        : row.status === 'running'
          ? now - row.created_at_ms
          : null,
    }));

    return {
      running: items.filter((item) => item.running).length,
      total: items.length,
      items: items.slice(0, 80),
    };
  }

  #readAgents(sessions, tasks) {
    let rows = [];
    try {
      rows = this.#query(`
        SELECT agent_name, agent_role, framework_type, pid, port, process_alive,
               last_active_at, main_session_id, source_project, creation_source,
               created_at, updated_at
        FROM agents
      `);
    } catch {
      rows = [];
    }

    const byName = new Map();
    for (const row of rows) {
      byName.set(row.agent_name, {
        name: row.agent_name,
        role: row.agent_role ?? '',
        framework: row.framework_type || '',
        pid: row.pid ?? null,
        port: row.port ?? null,
        processAlive: Number(row.process_alive ?? 0) === 1,
        lastActiveAt: row.last_active_at ?? null,
        mainSessionId: row.main_session_id ?? null,
        sourceProject: row.source_project ?? '',
        creationSource: row.creation_source ?? '',
        createdAt: row.created_at ?? null,
        updatedAt: row.updated_at ?? null,
        sessions: 0,
        runningSessions: 0,
        runningTasks: 0,
      });
    }

    // 会话表里出现的 agent 名（例如自定义 agent）也要纳入
    for (const session of sessions) {
      if (!byName.has(session.agent)) {
        byName.set(session.agent, {
          name: session.agent,
          role: '',
          framework: session.runtime || '',
          pid: null,
          port: null,
          processAlive: true,
          lastActiveAt: session.updatedAt,
          mainSessionId: null,
          sourceProject: '',
          creationSource: '',
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          sessions: 0,
          runningSessions: 0,
          runningTasks: 0,
        });
      }
    }

    for (const session of sessions) {
      const agent = byName.get(session.agent);
      if (!agent) continue;
      agent.sessions += 1;
      if (session.running) agent.runningSessions += 1;
      if (session.updatedAt && (!agent.lastActiveAt || session.updatedAt > agent.lastActiveAt)) {
        agent.lastActiveAt = session.updatedAt;
      }
    }
    for (const task of tasks.items) {
      if (!task.running) continue;
      const owner = sessions.find((session) => session.id === task.sessionId);
      const agent = owner ? byName.get(owner.agent) : null;
      if (agent) agent.runningTasks += 1;
    }

    return [...byName.values()].sort(
      (a, b) => b.runningSessions - a.runningSessions || b.sessions - a.sessions || a.name.localeCompare(b.name),
    );
  }

  #readStats(sessions, tasks, agents) {
    const runningSessions = sessions.filter((session) => session.running).length;
    return {
      sessions: sessions.length,
      runningSessions,
      idleSessions: sessions.length - runningSessions,
      taskSessions: sessions.filter((session) => session.kind === 'task').length,
      agents: agents.length,
      activeAgents: agents.filter((agent) => agent.runningSessions > 0).length,
      runningTasks: tasks.running,
      tasks: tasks.total,
      messages: sessions.reduce((sum, session) => sum + session.messageCount, 0),
    };
  }

  /**
   * 读取单个会话的消息流水（用于详情页实时展示）。
   */
  messages(sessionId, limit = 200) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    let rows = [];
    try {
      rows = this.#query(
        `SELECT session_id, msg_id, role, turn_id, created_at_ms, data_json
         FROM local_runtime_message_rows
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?`,
        [sessionId, safeLimit],
      );
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      return { ok: false, sessionId, messages: [], error: this.#lastError };
    }

    const messages = rows
      .reverse()
      .map((row) => {
        const record = safeParseJson(row.data_json, {}) ?? {};
        const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        return {
          id: row.msg_id,
          role: row.role || record.role || 'assistant',
          turnId: row.turn_id || null,
          at: row.created_at_ms,
          content: typeof record.msg_content === 'string' ? record.msg_content : '',
          thinking: typeof record.thinking_content === 'string' ? record.thinking_content : '',
          toolCalls: toolCalls.map((call) => ({
            name: call?.tool_name || call?.name || 'tool',
            id: call?.tool_call_id || call?.id || null,
          })),
        };
      });

    return { ok: true, sessionId, messages };
  }
}
