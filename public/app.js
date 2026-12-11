/**
 * AgentPulse前端。
 *
 * 数据流：
 *   SSE  /api/stream             → 全量活动快照（状态变化即推送）
 *   轮询 /api/messages/:tool/:id → 选中项的消息明细
 *   轮询 /api/usage              → Token / 成本 / 延迟统计
 */

import { logoHtml } from './logos.js';
import { createUsageView } from './usage.js';

const state = {
  snapshot: null,
  usage: null,
  view: 'live',
  filter: 'all',
  statusFilter: null,
  search: '',
  toolFilter: null,
  selectedKey: null,
  messages: [],
  connected: false,
  autoFollow: true,
  autoScroll: true,
  knownRunning: new Set(),
  primed: false,
  // 用户手动关掉过详情面板后，不再自动回填（避免用户刚关掉就被顶回来）
  detailDismissed: false,
  /** 窗口是否正在被拖动：期间暂停定时器与重绘，保证跟手。 */
  dragging: false,
  spark: {
    activeTools: [],
    runningSessions: [],
    runningProcesses: [],
    totalSessions: [],
    memoryMb: [],
  },
};

/** 状态色谱：与 CSS 变量一一对应（克制的中性色，高饱和只留给状态本身）。 */
const STATUS_META = {
  running: { label: '运行中', color: '#10b981', order: 0 },
  active: { label: '活跃', color: '#f59e0b', order: 1 },
  idle: { label: '空闲', color: '#3b82f6', order: 2 },
  unknown: { label: '未激活', color: '#64748b', order: 3 },
  error: { label: '异常', color: '#f43f5e', order: 4 },
  stale: { label: '历史', color: '#525c6e', order: 5 },
};

const SPARK_MAX = 44;

/** 用量视图实例（必须在使用它的初始化代码之前声明，避免 TDZ）。 */
let usageView = null;

const $ = (id) => document.getElementById(id);

const el = {
  conn: $('conn'),
  clock: $('clock'),
  ribbonBar: $('ribbon-bar'),
  ribbonLegend: $('ribbon-legend'),
  ribbonHint: $('ribbon-hint'),
  toolGrid: $('tool-grid'),
  panelCount: $('panel-count'),
  activityList: $('activity-list'),
  activityCount: $('activity-count'),
  lastRefresh: $('last-refresh'),
  search: $('search'),
  chips: $('chips'),
  detailPanel: $('detail-panel'),
  detail: $('detail'),
  detailEmpty: $('detail-empty'),
  detailTool: $('detail-tool'),
  detailStatus: $('detail-status'),
  detailTitle: $('detail-title'),
  detailMeta: $('detail-meta'),
  detailActions: $('detail-actions'),
  messageStream: $('message-stream'),
  detailClose: $('detail-close'),
  autoFollow: $('auto-follow'),
  autoScroll: $('auto-scroll'),
  scrim: $('scrim'),
  toastStack: $('toast-stack'),
  viewSwitch: $('view-switch'),
  viewLive: $('view-live'),
  viewUsage: $('view-usage'),
};

/* ------------------------------- 工具函数 ------------------------------- */

function formatDuration(ms) {
  if (ms === null || ms === undefined || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

function formatTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 紧凑的相对时间：刚刚 / 12 秒前 / 3 分钟前 / 2 小时前。 */
function formatAge(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 5) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/**
 * 洗掉会话摘要里的 Markdown 原始符号。
 * 摘要常常是模型自己写的 Markdown，直接展示会露出 `# OSS Landscape: ... ## 1)` 这种生硬原文。
 */
function stripMarkdown(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDateTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

function toast(message, kind = 'info', ttl = 3600) {
  const node = document.createElement('div');
  node.className = `toast${kind === 'error' ? ' is-error' : kind === 'success' ? ' is-success' : ''}`;
  node.textContent = message;
  el.toastStack.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .25s ease';
    setTimeout(() => node.remove(), 260);
  }, ttl);
}

function statusMeta(status) {
  return STATUS_META[status] ?? { label: status || '未知', color: '#5d677e', order: 9 };
}

function accentOf(toolId) {
  const tool = (state.snapshot?.tools || []).find((item) => item.id === toolId);
  return tool?.accent ?? '#64748b';
}

function toolShortName(toolId) {
  const tool = (state.snapshot?.tools || []).find((item) => item.id === toolId);
  return tool?.short ?? tool?.label ?? toolId;
}

/** hex + alpha → rgba() */
function alpha(hex, a) {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const num = parseInt(full, 16);
  return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${a})`;
}

/* ------------------------------ 迷你走势图 ------------------------------ */

function pushSpark(store, values) {
  // 首次采样时先铺一段同值，让图形立刻可读
  if (!store.length) {
    for (let i = 0; i < 8; i += 1) store.push(values);
  } else {
    store.push(values);
  }
  if (store.length > SPARK_MAX) store.shift();
}

function drawSparkline(canvas, values, color) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;

  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!values || !values.length) return;

  // 采样点不足时只画基线，避免单点被填成实心块
  if (values.length < 3) {
    ctx.beginPath();
    ctx.moveTo(0, height - 1.5);
    ctx.lineTo(width, height - 1.5);
    ctx.strokeStyle = alpha(color, 0.28);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(width - 1.5, height - 1.5, 1.8, 0, Math.PI * 2);
    ctx.fillStyle = alpha(color, 0.75);
    ctx.fill();
    return;
  }

  // 留 25% 顶部余量，恒定序列不会顶到边缘被填成实心块
  const max = Math.max(...values, 1) * 1.25;
  const step = width / (values.length - 1);
  const yOf = (v) => height - 1.5 - (v / max) * (height - 3);

  const path = () => {
    ctx.beginPath();
    values.forEach((v, i) => {
      const x = i * step;
      const y = yOf(v);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
  };

  path();
  ctx.lineTo(width, height);
  ctx.lineTo(0, height);
  ctx.closePath();
  const fill = ctx.createLinearGradient(0, 0, 0, height);
  fill.addColorStop(0, alpha(color, 0.13));
  fill.addColorStop(1, alpha(color, 0));
  ctx.fillStyle = fill;
  ctx.fill();

  path();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = alpha(color, 0.75);
  ctx.shadowBlur = 4;
  ctx.stroke();
  ctx.shadowBlur = 0;

  const lastX = width - 1;
  const lastY = yOf(values[values.length - 1]);
  ctx.beginPath();
  ctx.arc(lastX, lastY, 2.1, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(lastX, lastY, 4.2, 0, Math.PI * 2);
  ctx.fillStyle = alpha(color, 0.22);
  ctx.fill();
}

function renderStatSparks() {
  const tones = {
    activeTools: '#34d399',
    runningSessions: '#34d399',
    runningProcesses: '#5b8cff',
    totalSessions: '#60a5fa',
    memoryMb: '#b07cff',
  };
  document.querySelectorAll('[data-spark]').forEach((node) => {
    const key = node.dataset.spark;
    let canvas = node.querySelector('canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      node.appendChild(canvas);
    }
    drawSparkline(canvas, state.spark[key], tones[key] ?? '#5b8cff');
  });
}

/** 是否跑在 Electron 壳里（主进程会通过 IPC 推送快照 / 用量 / 系统状态）。 */
const IS_ELECTRON = Boolean(window.board?.onData);

/* ------------------------------- 数据连接 ------------------------------- */

function connectStream() {
  const source = new EventSource('/api/stream');

  source.addEventListener('open', () => {
    state.connected = true;
    setConnState('live', '实时连接');
  });

  source.addEventListener('state', (event) => {
    state.connected = true;
    setConnState('live', '实时连接');
    try {
      applySnapshot(JSON.parse(event.data));
    } catch (error) {
      console.error('快照解析失败', error);
    }
  });

  source.addEventListener('error', () => {
    state.connected = false;
    setConnState('error', '重连中');
  });
}

function setConnState(kind, text) {
  el.conn.dataset.state = kind;
  el.conn.querySelector('.conn-text').textContent = text;
}

/**
 * Electron 下改吃主进程推送。
 *
 * 主进程本来就在轮询并把结果推给两个窗口；渲染进程如果再自己跑
 * SSE + /api/usage + /api/system，等于同一份数据拉两遍。
 */
function connectIpcBridge() {
  if (!window.board?.onData) return;
  /** 上一次渲染过的用量快照时间戳：没变就不重绘。 */
  let lastUsageAt = 0;
  window.board.onData((payload) => {
    if (!payload) return;
    if (payload.snapshot) {
      state.connected = true;
      setConnState('live', '实时连接');
      applySnapshot(payload.snapshot);
    }
    if (payload.system) renderSystem(payload.system);
    if (payload.usage) {
      /*
       * 主进程每 1.5s 推一次 board:data，但 usage 要 5s 才真正重新采集，
       * 中间几次推的是同一个缓存对象。用 generatedAt 当签名，
       * 数据没变就不重绘——否则图表与表格每 1.5s 白跑一遍。
       */
      const stamp = Number(payload.usage.generatedAt) || 0;
      if (stamp !== lastUsageAt) {
        lastUsageAt = stamp;
        state.usage = payload.usage;
        if (state.view === 'usage' && usageView) {
          usageView.update(payload.usage, state.snapshot?.tools || []);
        }
      }
    }
  });
  window.board.onError?.(() => {
    state.connected = false;
    setConnState('error', '重连中');
  });
  // 拖动窗口时暂停定时器与过渡动画，松手后恢复
  window.board.onDragging?.((dragging) => {
    state.dragging = Boolean(dragging);
    document.body.classList.toggle('is-dragging', state.dragging);
  });
  // 首帧：主进程缓存的上一次推送
  window.board.get?.().then((payload) => {
    if (payload?.snapshot) applySnapshot(payload.snapshot);
    if (payload?.system) renderSystem(payload.system);
  });
}

function applySnapshot(snapshot) {
  const previousRunning = state.knownRunning;
  state.snapshot = snapshot;

  renderStats(snapshot);
  renderRibbon(snapshot);
  renderToolStrip(snapshot);
  renderActivityList(snapshot);

  // 用量视图里的"按工具 / 按模型 / 分维度明细"需要工具标签（中文名、配色），
  // 快照到达晚于用量数据，早期只能退化成 id，这里补一次重绘。
  if (state.view === 'usage' && usageView) {
    usageView.refreshTools(snapshot.tools || []);
  }

  // 详情面板随快照更新一次即可（不必每 500ms 全量重建）
  if (state.selectedKey) renderDetail();

  el.lastRefresh.textContent = `更新于 ${formatTime(snapshot.generatedAt)}`;

  const runningNow = new Set(
    (snapshot.activities || [])
      .filter((item) => item.status === 'running')
      .map((item) => item.key),
  );

  // 自动跳转：新出现的运行中活动，且用户没有手动选中过条目时，自动切过去。
  const newlyRunning = [...runningNow].filter((key) => !previousRunning.has(key));
  if (state.primed && state.autoFollow && !state.selectedKey && newlyRunning.length > 0) {
    const target = (snapshot.activities || []).find((item) => item.key === newlyRunning[0]);
    if (target) {
      selectActivity(target.key, { updateHash: true, reason: 'auto' });
      toast(`${target.toolLabel} 开始活动，已自动跳转`, 'success');
    }
  }
  state.knownRunning = runningNow;
  state.primed = true;

  // 详情面板默认填充：用户没有手动关掉过、也没选中任何条目时，
  // 默认落在第一条「运行中」活动上，避免右侧长期留一大块空状态。
  if (!state.selectedKey && !state.detailDismissed) {
    const activities = snapshot.activities || [];
    const target = activities.find((item) => item.status === 'running') || activities[0];
    if (target) selectActivity(target.key, { updateHash: false, reason: 'auto' });
  }

  if (state.selectedKey) renderDetail();
}

/* -------------------------------- 渲染 -------------------------------- */

function renderStats(snapshot) {
  const stats = snapshot.stats || {};
  $('stat-active').textContent = stats.activeTools ?? 0;
  $('stat-sessions').textContent = stats.runningSessions ?? 0;
  $('stat-processes').textContent = stats.runningProcesses ?? 0;
  $('stat-total').textContent = stats.totalSessions ?? 0;
  const memoryMb = Math.round(stats.memoryMb ?? 0);
  $('stat-memory').textContent = memoryMb >= 1024 ? `${(memoryMb / 1024).toFixed(1)} GB` : `${memoryMb} MB`;

  $('stat-active-hint').textContent = `共 ${stats.tools ?? 0} 个工具`;

  // 「运行中会话」原先写「活跃中 0」，和主数字含义重叠且自相矛盾。
  // 改成有时间信息量的维度：最近一次活跃是多久之前。
  const runningSessions = (snapshot.activities || []).filter(
    (item) => item.kind === 'session' && item.status === 'running',
  );
  const lastActive = runningSessions.reduce(
    (max, item) => Math.max(max, item.lastActivityAt || 0),
    0,
  );
  $('stat-sessions-hint').textContent = lastActive
    ? `最近 ${formatAge(Date.now() - lastActive)}`
    : '暂无运行中会话';

  $('stat-processes-hint').textContent = 'AI 工具进程';
  $('stat-total-hint').textContent = '含已归档会话';
  $('stat-memory-hint').textContent = `约 ${memoryMb} MB`;

  pushSpark(state.spark.memoryMb, Math.round(stats.memoryMb ?? 0));
  renderStatSparks();
}

/** 状态分布带：一眼看出所有活动的状态构成，点击可筛选。 */
function renderRibbon(snapshot) {
  const activities = snapshot?.activities || [];
  const counts = new Map();
  for (const item of activities) {
    counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  }

  const entries = [...counts.entries()].sort(
    (a, b) => statusMeta(a[0]).order - statusMeta(b[0]).order,
  );

  if (!entries.length) {
    el.ribbonBar.innerHTML = '';
    el.ribbonLegend.innerHTML = '<span class="ribbon-item">暂无活动</span>';
    el.ribbonHint.textContent = '';
    return;
  }

  const total = activities.length;
  el.ribbonBar.innerHTML = entries
    .map(([status, count]) => {
      const meta = statusMeta(status);
      const active = state.statusFilter === status ? ' is-active' : '';
      const pct = ((count / total) * 100).toFixed(1);
      return `<div class="ribbon-seg${active}" data-status="${escapeHtml(status)}"
                   title="${escapeHtml(meta.label)} ${count} 条 (${pct}%)"
                   style="flex:${count} 1 0;background:linear-gradient(90deg,${meta.color},${alpha(meta.color, 0.55)})"></div>`;
    })
    .join('');

  el.ribbonLegend.innerHTML = entries
    .map(([status, count]) => {
      const meta = statusMeta(status);
      const active = state.statusFilter === status ? ' is-active' : '';
      return `<span class="ribbon-item${active}" data-status="${escapeHtml(status)}">
                <i style="background:${meta.color};box-shadow:0 0 8px ${alpha(meta.color, 0.7)}"></i>
                ${escapeHtml(meta.label)} <b>${count}</b>
              </span>`;
    })
    .join('');

  el.ribbonHint.textContent = state.statusFilter
    ? `已按「${statusMeta(state.statusFilter).label}」筛选 · 再点取消`
    : `共 ${total} 条 · 点击色块筛选`;

  el.ribbonBar.querySelectorAll('.ribbon-seg').forEach((node) => {
    node.addEventListener('click', () => toggleStatusFilter(node.dataset.status));
  });
  el.ribbonLegend.querySelectorAll('.ribbon-item').forEach((node) => {
    node.addEventListener('click', () => toggleStatusFilter(node.dataset.status));
  });
}

function toggleStatusFilter(status) {
  state.statusFilter = state.statusFilter === status ? null : status;
  renderRibbon(state.snapshot);
  renderActivityList(state.snapshot);
}

function renderToolStrip(snapshot) {
  if (!snapshot) {
    el.toolGrid.innerHTML = '<div class="empty-state" style="padding:8px">正在识别 AI 工具…</div>';
    return;
  }

  const tools = snapshot.tools || [];
  if (!tools.length) {
    el.toolGrid.innerHTML = '<div class="empty-state" style="padding:8px">未检测到 AI 工具</div>';
    return;
  }

  el.toolGrid.innerHTML = tools
    .map((tool) => {
      const active = state.toolFilter === tool.id;
      const status = tool.status || 'unknown';
      // 未激活 / 已归档的工具整体降噪，视线先落在真正在跑的那几个上
      const dim = status === 'unknown' || status === 'stale' ? ' is-inactive' : '';
      const bits = [];
      if (tool.runningSessionCount) bits.push(`<em>${tool.runningSessionCount}</em> 运行`);
      if (tool.sessionCount) bits.push(`${tool.sessionCount} 会话`);
      if (tool.processCount) bits.push(`${tool.processCount} 进程`);
      if (tool.memoryMb) bits.push(`${tool.memoryMb}MB`);
      if (!bits.length) bits.push('无活动');
      return `
        <button class="tool-card${tool.running ? ' is-running' : ''}${active ? ' is-active' : ''}${dim}"
                data-tool="${escapeHtml(tool.id)}"
                data-status="${escapeHtml(status)}"
                style="--tool-accent:${escapeHtml(tool.accent || '#64748b')}">
          <div class="tool-card-top">
            ${logoHtml(tool.id, {
              label: tool.label,
              accent: tool.accent || '#64748b',
              size: 22,
              className: 'tool-card-logo',
            })}
            <span class="tool-name">${escapeHtml(tool.label)}</span>
            <span class="tool-status status-pill" data-state="${escapeHtml(status)}"><i></i><span>${escapeHtml(
              statusMeta(status).label,
            )}</span></span>
          </div>
          <div class="tool-meta">${bits.join(' · ')}</div>
        </button>`;
    })
    .join('');

  el.toolGrid.querySelectorAll('.tool-card').forEach((node) => {
    node.addEventListener('click', () => {
      const id = node.dataset.tool;
      state.toolFilter = state.toolFilter === id ? null : id;
      renderToolStrip(state.snapshot);
      renderActivityList(state.snapshot);
    });
  });
}

function matchesFilter(item) {
  if (state.statusFilter && item.status !== state.statusFilter) return false;
  switch (state.filter) {
    case 'running':
      return item.status === 'running';
    case 'session':
      return item.kind === 'session';
    case 'process':
      return item.kind === 'process';
    default:
      return true;
  }
}

function matchesSearch(item) {
  if (!state.search) return true;
  const needle = state.search.toLowerCase();
  return (
    (item.title || '').toLowerCase().includes(needle) ||
    (item.summary || '').toLowerCase().includes(needle) ||
    (item.toolLabel || '').toLowerCase().includes(needle) ||
    (item.workspace || '').toLowerCase().includes(needle) ||
    (item.nativeId || '').toLowerCase().includes(needle)
  );
}

function visibleActivities() {
  const items = state.snapshot?.activities || [];
  return items.filter(
    (item) =>
      matchesFilter(item) &&
      matchesSearch(item) &&
      (!state.toolFilter || item.tool === state.toolFilter),
  );
}

function renderActivityList(snapshot) {
  if (!snapshot) {
    el.activityList.innerHTML =
      '<div class="empty-state">正在扫描本机 AI 工具与活动…<br /><span style="font-size:11px;opacity:.7">首次扫描需要读取各工具会话库，约 1–2 秒</span></div>';
    el.activityCount.textContent = '扫描中';
    return;
  }

  const items = visibleActivities();
  el.activityCount.textContent = `${items.length} 条活动`;
  if (el.panelCount) el.panelCount.textContent = String(items.length);

  if (!items.length) {
    el.activityList.innerHTML = '<div class="empty-state">没有符合条件的活动</div>';
    return;
  }

  el.activityList.innerHTML = items
    .map((item) => {
      const meta = statusMeta(item.status);
      const age = item.lastActivityAt ? Date.now() - item.lastActivityAt : null;
      const foot = [];
      if (item.kind === 'session' && item.messageCount !== null && item.messageCount !== undefined) {
        foot.push(`${item.messageCount} 条消息`);
      }
      if (item.kind === 'process') {
        foot.push(`PID ${item.pid}`);
        if (item.helperCount) foot.push(`${item.helperCount} 个子进程`);
        if (item.memoryMb) foot.push(`${item.memoryMb}MB`);
      }
      if (item.workspace) foot.push(item.workspace);
      const ageText = age === null ? '' : `${formatDuration(age)}前`;
      foot.push(ageText);
      const footItems = foot.filter(Boolean).filter((text) => text !== ageText);

      // 进程条目：标题提炼成可执行文件名，完整命令行折叠成单行省略并挂 Tooltip
      const isProcess = item.kind === 'process';
      const title = isProcess ? item.processName || item.title : item.title;
      const rawSummary = isProcess ? item.cmdline || item.summary || '' : item.summary || '';
      const summary = isProcess ? rawSummary : stripMarkdown(rawSummary);

      return `
        <button class="activity${state.selectedKey === item.key ? ' is-selected' : ''}"
                data-key="${escapeHtml(item.key)}"
                data-status="${escapeHtml(item.status)}"
                style="--tool-accent:${escapeHtml(accentOf(item.tool))};--status:${meta.color};--status-soft:${alpha(meta.color, 0.14)};--status-glow:${alpha(meta.color, 0.45)}">
          <div class="activity-head">
            <span class="tool-badge tool-badge-logo">${logoHtml(item.tool, {
              label: item.toolLabel,
              accent: accentOf(item.tool),
              size: 15,
            })}<span>${escapeHtml(toolShortName(item.tool))}</span></span>
            <span class="activity-title">${escapeHtml(title)}</span>
            <span class="status-pill" data-state="${escapeHtml(item.status)}"><i></i><span>${escapeHtml(meta.label)}</span></span>
          </div>
          ${
            summary
              ? `<div class="activity-summary${isProcess ? ' activity-cmd' : ''}"${
                  isProcess ? ` title="${escapeHtml(rawSummary)}"` : ''
                }>${escapeHtml(summary)}</div>`
              : ''
          }
          <div class="activity-foot">${footItems
            .map((text) => `<span>${escapeHtml(text)}</span>`)
            .join('')}${
            ageText
              ? `<span class="activity-age" data-age-key="${escapeHtml(item.key)}">${escapeHtml(
                  ageText,
                )}</span>`
              : ''
          }</div>
        </button>`;
    })
    .join('');
}

/* 活动列表用事件委托：整块 innerHTML 重建后不必再逐条绑监听器。 */
el.activityList.addEventListener('click', (event) => {
  const node = event.target.closest('.activity');
  if (!node?.dataset.key) return;
  selectActivity(node.dataset.key, { updateHash: true, reason: 'click' });
});

function findActivity(key) {
  return (state.snapshot?.activities || []).find((item) => item.key === key) ?? null;
}

function renderDetail() {
  const item = state.selectedKey ? findActivity(state.selectedKey) : null;

  if (!item) {
    el.detail.hidden = true;
    el.detailEmpty.hidden = false;
    el.detailPanel.classList.remove('is-open');
    el.detailPanel.setAttribute('aria-hidden', 'true');
    el.scrim.hidden = true;
    return;
  }

  el.detailEmpty.hidden = true;
  el.detail.hidden = false;
  el.detailPanel.classList.add('is-open');
  el.detailPanel.setAttribute('aria-hidden', 'false');
  el.scrim.hidden = false;

  const accent = accentOf(item.tool);
  const meta = statusMeta(item.status);
  el.detail.style.setProperty('--tool-accent', accent);
  el.detailTool.textContent = item.toolLabel;
  el.detailTool.style.setProperty('--tool-accent', accent);
  el.detailStatus.dataset.state = item.status;
  el.detailStatus.style.setProperty('--status', meta.color);
  el.detailStatus.style.setProperty('--status-soft', alpha(meta.color, 0.14));
  el.detailStatus.querySelector('span').textContent = meta.label;
  el.detailTitle.textContent = item.title;

  const rows = [
    ['工具', item.toolLabel],
    ['状态', meta.label],
    ['ID', item.nativeId],
    item.kind === 'session' ? ['类型', item.sessionKind || item.kind] : null,
    ['工作区', item.workspace || '—'],
    ['最近活动', formatDateTime(item.lastActivityAt)],
    item.startedAt ? ['开始于', formatDateTime(item.startedAt)] : null,
    item.messageCount !== null && item.messageCount !== undefined
      ? ['消息数', String(item.messageCount)]
      : null,
    item.kind === 'process' ? ['PID', String(item.pid)] : null,
    item.kind === 'process' && item.processName ? ['进程', item.processName] : null,
    item.kind === 'process' && item.memoryMb ? ['内存', `${item.memoryMb} MB`] : null,
    item.kind === 'process' && item.startedAt
      ? ['进程启动', formatDateTime(item.startedAt)]
      : null,
    item.model ? ['模型', item.model] : null,
    item.agent ? ['Agent', item.agent] : null,
    item.runningTasks ? ['运行任务', `${item.runningTasks} 个`] : null,
    item.error ? ['错误', item.error] : null,
  ].filter(Boolean);

  el.detailMeta.innerHTML = rows
    .map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('');
  // 给"最近活动"这一行的值打标记，500ms 计时器只改它的文字，不重建整块面板
  el.detailMeta.querySelectorAll('dt').forEach((dt) => {
    if (dt.textContent === '最近活动') dt.nextElementSibling?.setAttribute('data-meta-age', '1');
  });

  const actions = [];
  if (item.kind === 'session' && item.tool === 'minimax-code') {
    actions.push({ id: 'jump', label: '在桌面端打开', primary: true });
  }
  if (item.workspace) {
    actions.push({ id: 'workspace', label: '打开工作区' });
  }
  actions.push({ id: 'copy', label: '复制 ID' });

  el.detailActions.innerHTML = actions
    .map(
      (action) =>
        `<button class="btn${action.primary ? ' btn-primary' : ''}" data-action="${action.id}">${escapeHtml(action.label)}</button>`,
    )
    .join('');

  el.detailActions.querySelectorAll('button').forEach((node) => {
    node.addEventListener('click', () => handleAction(node.dataset.action, item));
  });
}

/* ------------------------------- 消息流 ------------------------------- */

let messageTimer = null;
/** 搜索输入防抖句柄。 */
let searchDebounce = null;

async function loadMessages() {
  const item = state.selectedKey ? findActivity(state.selectedKey) : null;
  if (!item) return;
  if (item.kind === 'process') {
    state.messages = [];
    renderMessages();
    return;
  }
  try {
    const res = await fetch(
      `/api/messages/${encodeURIComponent(item.tool)}/${encodeURIComponent(item.nativeId)}?limit=120`,
    );
    if (!res.ok) return;
    const data = await res.json();
    if (state.selectedKey !== item.key) return;
    state.messages = data.messages || [];
    renderMessages();
  } catch {
    /* 网络抖动忽略 */
  }
}

function renderMessages() {
  if (!state.messages.length) {
    el.messageStream.innerHTML = '<div class="empty-state">暂无消息明细</div>';
    return;
  }

  el.messageStream.innerHTML = state.messages
    .map((message) => {
      const tools = (message.tools || []).filter(Boolean);
      const toolsHtml = tools.length
        ? `<div class="message-tools">${tools
            .map((name) => `<span class="tool-chip">${escapeHtml(name)}</span>`)
            .join('')}</div>`
        : '';
      const thinking = message.thinking
        ? `<div class="message-thinking">${escapeHtml(message.thinking)}</div>`
        : '';
      const body = message.text
        ? `<div class="message-body">${escapeHtml(message.text)}</div>`
        : toolsHtml
          ? ''
          : '<div class="message-body" style="color:var(--text-faint)">（无正文）</div>';
      return `
        <div class="message" data-role="${escapeHtml(message.role)}">
          <div class="message-head">
            <span class="message-role">${escapeHtml(message.role)}</span>
            <span>${formatTime(message.at)}</span>
          </div>
          ${body}
          ${toolsHtml}
          ${thinking}
        </div>`;
    })
    .join('');

  if (state.autoScroll) {
    el.messageStream.scrollTop = el.messageStream.scrollHeight;
  }
}

/* ------------------------------- 路由跳转 ------------------------------- */

function selectActivity(key, { updateHash = true, reason = 'click' } = {}) {
  if (!key) return;
  state.selectedKey = key;
  state.messages = [];
  // 用户主动点选说明他想要看这条，恢复自动回填
  if (reason === 'click') state.detailDismissed = false;

  if (updateHash) {
    const target = `#/a/${encodeURIComponent(key)}`;
    if (window.location.hash !== target) {
      window.history.pushState({}, '', target);
    }
  }

  renderActivityList(state.snapshot);
  renderDetail();
  renderMessages();

  clearInterval(messageTimer);
  messageTimer = setInterval(pollMessages, 1500);
  loadMessages();
}

/**
 * 消息轮询的守门人。
 *
 * 页面在后台、或已切到用量视图时不必再拉消息明细——
 * 既省请求也避免用户回来时看到一堆过期数据。
 */
function pollMessages() {
  if (document.hidden) return;
  if (state.view !== 'live') return;
  loadMessages();
}

function closeDetail() {
  state.selectedKey = null;
  // 手动关闭后不再自动回填，否则用户刚关掉就会被顶回来
  state.detailDismissed = true;
  clearInterval(messageTimer);
  messageTimer = null;
  state.messages = [];
  if (window.location.hash) {
    window.history.pushState({}, '', window.location.pathname + window.location.search);
  }
  renderActivityList(state.snapshot);
  renderDetail();
}

function readHash() {
  const match = window.location.hash.match(/^#\/a\/(.+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

/* -------------------------------- 动作 -------------------------------- */

async function handleAction(action, item) {
  if (action === 'copy') {
    try {
      await navigator.clipboard.writeText(item.nativeId);
      toast('已复制 ID', 'success');
    } catch {
      toast('复制失败，请手动选择', 'error');
    }
    return;
  }

  if (action === 'workspace') {
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: item.workspace }),
      });
      const data = await res.json();
      toast(data.ok ? '已在文件管理器中打开' : data.error || '打开失败', data.ok ? 'success' : 'error');
    } catch {
      toast('打开工作区失败', 'error');
    }
    return;
  }

  if (action === 'jump') {
    try {
      await navigator.clipboard.writeText(item.nativeId).catch(() => {});
    } catch {
      /* 剪贴板不可用时忽略 */
    }
    try {
      const res = await fetch('/api/jump', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: item.nativeId }),
      });
      const data = await res.json();
      toast(
        data.ok ? '已唤起 MiniMax Code（桌面端暂不支持按 ID 直达会话）' : data.error || '唤起失败',
        data.ok ? 'success' : 'error',
        5000,
      );
    } catch {
      toast('唤起桌面端失败', 'error');
    }
  }
}

/* ------------------------------- 事件绑定 ------------------------------- */

el.chips.addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) return;
  state.filter = chip.dataset.filter;
  el.chips.querySelectorAll('.chip').forEach((node) => node.classList.toggle('is-active', node === chip));
  renderActivityList(state.snapshot);
});

el.search.addEventListener('input', () => {
  // 防抖 150ms：输入过程中不必每个字符都重建整张活动列表
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    state.search = el.search.value.trim();
    renderActivityList(state.snapshot);
  }, 150);
});

el.detailClose.addEventListener('click', closeDetail);
el.scrim.addEventListener('click', closeDetail);

el.autoFollow.addEventListener('change', () => {
  state.autoFollow = el.autoFollow.checked;
});

el.autoScroll.addEventListener('change', () => {
  state.autoScroll = el.autoScroll.checked;
});

window.addEventListener('popstate', () => {
  const key = readHash();
  if (key) selectActivity(key, { updateHash: false, reason: 'history' });
  else closeDetail();
});

window.addEventListener('resize', () => {
  renderStatSparks();
  // 用量视图的图表是 canvas 手绘的，窗口尺寸变了必须重画，否则会被拉伸模糊
  if (state.view === 'usage' && usageView && state.usage) {
    usageView.redraw(state.usage, state.snapshot?.tools || []);
  }
});

/* ------------------------------- 计时刷新 ------------------------------- */

/**
 * 计时刷新：只更新"距今多久"这类纯时间文案。
 *
 * 之前每 500ms 调一次 renderDetail()，会整块重写 #detail-meta 与
 * #detail-actions 并重挂监听器——按钮点击偶发失效、文字也选不中。
 * 现在详情随快照（1.5s）更新，这里只改文本节点。
 *
 * 窗口正在被拖动时整屏都在重绘，这里再改文本会加剧掉帧，所以直接跳过。
 */
setInterval(() => {
  if (state.dragging) return;
  const now = Date.now();
  el.clock.textContent = formatTime(now);
  if (!state.snapshot) return;

  el.activityList.querySelectorAll('.activity-age').forEach((node) => {
    const item = findActivity(node.dataset.ageKey);
    if (!item?.lastActivityAt) return;
    node.textContent = `${formatDuration(now - item.lastActivityAt)}前`;
  });

  const metaAge = el.detailMeta.querySelector('[data-meta-age]');
  if (metaAge && state.selectedKey) {
    const item = findActivity(state.selectedKey);
    if (item?.lastActivityAt) metaAge.textContent = formatDateTime(item.lastActivityAt);
  }
}, 500);

el.clock.textContent = formatTime(Date.now());
renderToolStrip(null);
renderActivityList(null);
setView('live');
applyHashView();
// 首屏深链：#/a/<tool>:<id> 直接落到对应活动详情
{
  const initialKey = readHash();
  if (initialKey) selectActivity(initialKey, { updateHash: false, reason: 'history' });
}
if (IS_ELECTRON) connectIpcBridge();
else connectStream();
loadUsage();
/* ------------------------------ 用量视图 ------------------------------ */

async function loadUsage() {
  try {
    const response = await fetch('./api/usage', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    state.usage = data;
    if (state.view === 'usage') {
      if (!usageView) usageView = createUsageView(el.viewUsage);
      usageView.update(data, state.snapshot?.tools || []);
    }
  } catch {
    /* 用量接口失败不影响实时视图 */
  }
}

function setView(view) {
  if (view !== 'live' && view !== 'usage') return;
  state.view = view;
  el.viewLive.hidden = view !== 'live';
  el.viewUsage.hidden = view !== 'usage';
  // 实时视图专属区块（指标条 / 状态分布 / 工具条）在用量视图下让位
  document.querySelectorAll('[data-live-only]').forEach((node) => {
    node.hidden = view !== 'live';
  });
  el.viewSwitch.querySelectorAll('.view-tab').forEach((node) => {
    const active = node.dataset.view === view;
    node.classList.toggle('is-active', active);
    node.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.body.dataset.view = view;

  if (view === 'usage') {
    if (!usageView) usageView = createUsageView(el.viewUsage);
    usageView.update(state.usage, state.snapshot?.tools || []);
    // Electron 下用量由主进程随 board:data 推送，不必自己再拉一次
    if (!IS_ELECTRON) loadUsage();
    // 重新触发入场动画（窗口在后台时首帧动画可能没跑起来）
    requestAnimationFrame(() => {
      el.viewUsage.querySelectorAll('.usage-card, .usage-kpi').forEach((node) => {
        node.style.animation = 'none';
        void node.offsetHeight;
        node.style.animation = '';
      });
    });
  } else if (state.selectedKey) {
    // 切回实时视图：消息轮询在用量视图下是暂停的，这里立即补一次
    loadMessages();
  }
}

el.viewSwitch.addEventListener('click', (event) => {
  const tab = event.target.closest('.view-tab');
  if (!tab) return;
  setView(tab.dataset.view);
});

// 支持 #usage 深链：桌面端 / 外部链接可以直接打开用量视图
function applyHashView() {
  if (window.location.hash === '#usage' && state.view !== 'usage') setView('usage');
  if (window.location.hash === '#live' && state.view !== 'live') setView('live');
}

window.addEventListener('hashchange', () => {
  applyHashView();
  const key = readHash();
  if (key) selectActivity(key, { updateHash: false, reason: 'history' });
});

// 用量刷新频率低于实时快照，避免频繁读盘。
// Electron 下用量由主进程随 board:data 推送，不再自己轮询。
if (!IS_ELECTRON) {
  setInterval(() => {
    if (state.view === 'usage') loadUsage();
  }, 5000);
}

// 桌面端用 titleBarStyle: 'hidden'，原生窗口按钮浮在右上角，
// 需要给顶栏右侧留出空间（CSS 依据这个 class 调整内边距）。
if (window.board?.openMain) {
  document.body.classList.add('is-electron');
}

/* ------------------------------ 系统状态栏 ------------------------------ */

/** 网络速率的滚动峰值：用来把「当前吞吐」换算成一条可读的进度条。 */
const sysPeak = { network: 0 };

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB/s`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB/s`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB/s`;
  return `${Math.round(n)} B/s`;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

function setSysBar(id, percent) {
  const bar = $(id);
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, percent || 0)).toFixed(1)}%`;
}

function renderSystem(data) {
  if (!data) return;
  const cpu = data.cpu || {};
  const memory = data.memory || {};
  const network = data.network || {};

  // ---- CPU ----
  const cpuPercent = Number(cpu.percent) || 0;
  $('sys-cpu').textContent = `${cpuPercent}%`;
  $('sys-cpu-sub').textContent = `${cpu.cores || 0} 核`;
  setSysBar('sys-cpu-bar', cpuPercent);

  // ---- 内存 ----
  const memPercent = Number(memory.percent) || 0;
  $('sys-memory').textContent = formatSize(memory.used);
  $('sys-memory-sub').textContent = `${memPercent}% / ${formatSize(memory.total)}`;
  setSysBar('sys-memory-bar', memPercent);

  // ---- 网络 ----
  if (network.available === false) {
    $('sys-network').textContent = '不可用';
    $('sys-network-sub').textContent = '—';
    setSysBar('sys-network-bar', 0);
  } else {
    const up = Number(network.up) || 0;
    const down = Number(network.down) || 0;
    const speed = up + down;
    // 峰值缓慢衰减，网络安静下来时进度条自然归零
    sysPeak.network = Math.max(sysPeak.network * 0.97, speed, 1);
    $('sys-network').textContent = `↓ ${formatBytes(down)}`;
    $('sys-network-sub').textContent = `↑ ${formatBytes(up)} · 累计 ${formatSize(
      (network.downTotal || 0) + (network.upTotal || 0),
    )}`;
    setSysBar('sys-network-bar', (speed / sysPeak.network) * 100);
  }
}

async function loadSystem() {
  try {
    const response = await fetch('./api/system', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    renderSystem(data);
  } catch {
    /* 系统状态失败不影响看板主体 */
  }
}

if (IS_ELECTRON) {
  // Electron 下系统状态由主进程随 board:data 一起推，不用自己轮询
  window.board.get?.().then((payload) => {
    if (payload?.system) renderSystem(payload.system);
  });
} else {
  loadSystem();
  setInterval(loadSystem, 1500);
}
