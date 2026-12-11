/**
 * 悬浮窗逻辑。
 *
 * 数据由主进程通过 IPC 推送（board:data），页面只负责渲染。
 */
const STATUS = {
  running: { label: '运行中', tone: 'running' },
  active: { label: '等待输入', tone: 'waiting' },
  idle: { label: '空闲', tone: 'idle' },
  stale: { label: '历史', tone: 'stale' },
  unknown: { label: '未激活', tone: 'offline' },
  error: { label: '异常', tone: 'error' },
};

const LOGOS = {
  'claude-code': 'claude-code.png',
  codex: 'codex.png',
  codebuddy: 'codebuddy.png',
  'minimax-code': 'minimax-code.png',
  gemini: 'gemini.png',
  antigravity: 'antigravity.png',
  cursor: 'cursor.png',
  trae: 'trae.png',
  doubao: 'doubao.png',
  opencode: 'opencode.png',
  qwen: 'qwen.png',
  cline: 'cline.png',
  kimi: 'kimi.png',
  glm: 'glm.png',
  deepseek: 'deepseek.png',
  windsurf: 'windsurf.png',
  copilot: 'copilot.png',
  grok: 'grok.png',
  droid: 'droid.png',
  openclaw: 'openclaw.png',
  zed: 'zed.png',
};

const $ = (id) => document.getElementById(id);

function formatTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatUsd(value) {
  const n = Number(value) || 0;
  if (n === 0) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/** 紧凑的速率显示：12K/s、1.2M/s。 */
function formatRate(value) {
  const n = Number(value) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}M/s`;
  if (n >= 1024) return `${Math.round(n / 1024)}K/s`;
  return `${Math.round(n)}B/s`;
}

/** 紧凑的容量显示：12.4G、840M。 */
function formatSize(value) {
  const n = Number(value) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}G`;
  if (n >= 1024 * 1024) return `${Math.round(n / 1024 / 1024)}M`;
  return `${Math.round(n / 1024)}K`;
}

/** 转义要拼进 innerHTML 的文本，避免工具名里的特殊字符破坏结构。 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** 颜色值只允许 #rgb / #rrggbb，其他一律回退默认色。 */
function safeColor(value, fallback = '#64748b') {
  const text = String(value ?? '').trim();
  return /^#[0-9a-f]{3}$|^#[0-9a-f]{6}$/i.test(text) ? text : fallback;
}

function logoHtml(tool) {
  const file = LOGOS[tool.id];
  const accent = safeColor(tool.accent);
  const base = window.board?.logoBase || '../public/logos/';
  const initial = escapeHtml((tool.label || '?').slice(0, 1).toUpperCase());
  if (file) {
    return `<span class="tool-logo"><img src="${base}${file}" alt="" onerror="this.parentNode.outerHTML='<span class=&quot;tool-logo w-logo-text&quot; style=&quot;--logo-accent:${accent}&quot;>${initial}</span>'"></span>`;
  }
  return `<span class="tool-logo w-logo-text" style="--logo-accent:${accent}">${initial}</span>`;
}

/**
 * 环形进度的弧线：真实 SVG A 弧，不用 stroke-dasharray 伪装。
 * 画布 120×120，圆心 (60,60)，半径 50，起点在正上方顺时针扫。
 */
function ringPath(share) {
  const s = Math.max(0, Math.min(1, Number(share) || 0));
  if (s <= 0) return '';
  const r = 50;
  const cx = 60;
  const cy = 60;
  if (s >= 0.999) {
    // 整圆：单条 A 弧画不出闭合圆，拆成两个半圆
    return `M${cx} ${cy - r}A${r} ${r} 0 1 1 ${cx} ${cy + r}A${r} ${r} 0 1 1 ${cx} ${cy - r}`;
  }
  const a0 = -Math.PI / 2;
  const a1 = a0 + s * Math.PI * 2;
  const x0 = cx + r * Math.cos(a0);
  const y0 = cy + r * Math.sin(a0);
  const x1 = cx + r * Math.cos(a1);
  const y1 = cy + r * Math.sin(a1);
  const large = s > 0.5 ? 1 : 0;
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

function render(payload) {
  const snapshot = payload?.snapshot;
  const usage = payload?.usage;
  if (!snapshot) return;

  const tools = snapshot.tools || [];
  const activities = snapshot.activities || [];

  const runningTools = tools.filter((tool) => tool.status === 'running');
  const runningSessions = activities.filter(
    (item) => item.kind === 'session' && item.status === 'running',
  ).length;

  // ---- 顶部脉冲点 ----
  const anyRunning = runningTools.length > 0 || runningSessions > 0;
  $('pulse').classList.toggle('is-running', anyRunning);

  // ---- 数字 ----
  $('s-running').textContent = String(runningTools.length);
  $('s-activities').textContent = String(activities.length);
  const rate = usage?.burn?.perMinute ?? 0;
  $('s-rate').textContent = rate >= 1000 ? `${(rate / 1000).toFixed(1)}K` : String(rate);

  // ---- 环形进度：运行中工具占比 ----
  const share = tools.length ? runningTools.length / tools.length : 0;
  const ring = $('ring-fg');
  if (ring) {
    ring.setAttribute('d', ringPath(share));
    ring.style.stroke = anyRunning ? 'var(--status-running)' : 'var(--status-offline)';
  }
  $('r-running').textContent = String(runningTools.length);

  // ---- 工具列表 ----
  const list = tools.slice(0, 4);
  $('w-tools').innerHTML = list
    .map((tool) => {
      const meta = STATUS[tool.status] || STATUS.unknown;
      const detail = tool.runningSessionCount
        ? `${tool.runningSessionCount} 会话在跑`
        : tool.processCount
          ? `${tool.processCount} 进程`
          : meta.label;
      return `<li>
        ${logoHtml(tool)}
        <span class="w-name">${escapeHtml(tool.label)}</span>
        <span class="w-state">${escapeHtml(detail)}</span>
      </li>`;
    })
    .join('');

  // ---- 底栏 ----
  if (usage) {
    $('f-tokens').textContent = `${formatTokens(usage.totals?.total)} token`;
    $('f-cache').textContent = `缓存 ${((usage.cacheHitRate || 0) * 100).toFixed(0)}%`;
    $('f-cost').textContent = formatUsd(usage.cost?.usd);
  }

  // ---- 底部系统状态行 ----
  renderSystem(payload?.system);

  // ---- 迷你模式 ----
  renderMini(runningTools, anyRunning, rate, tools);
}

/** 系统状态行：CPU / 内存 / 网络。 */
function renderSystem(system) {
  if (!system) return;
  const cpu = system.cpu || {};
  const memory = system.memory || {};
  const network = system.network || {};

  const cpuText = `${cpu.percent ?? 0}%`;
  const memText = formatSize(memory.used);
  const netText = network.available === false ? '—' : `↓${formatRate(network.down)}`;
  for (const [id, text] of [
    ['w-cpu', cpuText],
    ['w-mem', memText],
    ['w-net', netText],
    ['m-cpu', cpuText],
    ['m-mem', memText],
    ['m-net', netText],
  ]) {
    const node = $(id);
    if (node) node.textContent = text;
  }
}

/** 迷你模式：运行中数 / token 速率 / 在线工具 logo。 */
function renderMini(runningTools, anyRunning, rate, tools) {
  $('pulse-mini').classList.toggle('is-running', anyRunning);
  $('m-running').textContent = String(runningTools.length);
  $('m-rate').textContent = rate >= 1000 ? `${(rate / 1000).toFixed(1)}K` : String(rate);

  const online = tools.filter((tool) => tool.status !== 'unknown' && tool.status !== 'stale');
  const shown = online.slice(0, 3);
  const more = online.length - shown.length;
  $('m-logos').innerHTML =
    shown.map((tool) => logoHtml(tool)).join('') +
    (more > 0 ? `<span class="w-mini-more">+${more}</span>` : '');
}

/* ------------------------------ 模式切换 ------------------------------ */

/**
 * 两种尺寸：
 *   full 普通 344×282
 *   mini 迷你 214×60（两行胶囊）
 */
const MODES = {
  full: { width: 344, height: 282, label: '普通' },
  mini: { width: 214, height: 60, label: '迷你' },
};
const LABELS = { full: '普通', mini: '迷你' };
let currentMode = 'full';

function applyMode(mode, notify = true) {
  if (!MODES[mode]) return;
  currentMode = mode;
  document.body.dataset.mode = currentMode;
  $('btn-compact').title = `切换尺寸：${LABELS[currentMode]} → ${LABELS[otherMode(currentMode)]}`;
  if (notify) window.board.resizeWidget(MODES[currentMode].width, MODES[currentMode].height, currentMode);
}

function otherMode(mode) {
  return mode === 'full' ? 'mini' : 'full';
}

/* ------------------------------ 交互 ------------------------------ */

/**
 * 拖动实现（JS pointer 事件，不用 -webkit-app-region: drag）。
 *
 * CSS drag 在透明窗口上会吞掉指针事件，出现"有时拖得动、有时拖不动"；
 * 这里改为自己跟踪指针，配合 setPointerCapture 保证鼠标移出元素后依然跟手。
 * 位移只作为增量发给主进程，实际位置由主进程按光标绝对坐标算，丢帧不累积误差。
 */
const dragState = {
  active: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  element: null,
};

/** 这些元素上的按下不应触发拖动（是按钮，不是拖动把手）。 */
function isInteractiveTarget(target) {
  return Boolean(target?.closest?.('button, .w-btn'));
}

function onDragStart(event) {
  if (event.button !== 0 && event.pointerType === 'mouse') return;
  if (isInteractiveTarget(event.target)) return;
  dragState.active = true;
  dragState.pointerId = event.pointerId;
  dragState.startX = event.screenX;
  dragState.startY = event.screenY;
  dragState.element = event.currentTarget;
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch {
    /* 某些环境不支持指针捕获，忽略 */
  }
  document.body.classList.add('is-dragging');
  window.board.startWidgetDrag();
  event.preventDefault();
}

function onDragMove(event) {
  if (!dragState.active || event.pointerId !== dragState.pointerId) return;
  window.board.moveWidgetDrag(event.screenX - dragState.startX, event.screenY - dragState.startY);
  event.preventDefault();
}

function onDragEnd(event) {
  if (!dragState.active) return;
  if (event && event.pointerId !== undefined && event.pointerId !== dragState.pointerId) return;
  const pointerId = dragState.pointerId;
  const element = dragState.element;
  dragState.active = false;
  dragState.pointerId = null;
  dragState.element = null;
  if (element) {
    try {
      element.releasePointerCapture(pointerId);
    } catch {
      /* 忽略 */
    }
  }
  document.body.classList.remove('is-dragging');
  window.board.endWidgetDrag();
}

/** 把某个元素登记为拖动把手。 */
function registerDragHandle(element) {
  if (!element) return;
  element.addEventListener('pointerdown', onDragStart);
  element.addEventListener('pointermove', onDragMove);
  element.addEventListener('pointerup', onDragEnd);
  element.addEventListener('pointercancel', onDragEnd);
}

registerDragHandle($('drag-handle'));
// 迷你版整块胶囊都是拖动把手（mini-drag 是它的子元素，不要重复注册，
// 否则一次按下会冒泡触发两次 onDragStart）。
registerDragHandle($('mini-view'));
// 普通态正文区（统计卡、工具列表）也能拖，用户不必非按标题栏。
registerDragHandle($('w-body'));
// 兜底：指针在窗口外松开时也要复位
window.addEventListener('blur', () => onDragEnd());
document.addEventListener('pointerup', onDragEnd);

$('btn-open').addEventListener('click', () => window.board.openMain());
$('btn-hide').addEventListener('click', () => window.board.toggleWidget());
$('btn-compact').addEventListener('click', () => applyMode(otherMode(currentMode)));
$('btn-expand-mini').addEventListener('click', (event) => {
  event.stopPropagation();
  applyMode('full');
});

window.board.onData(render);
window.board.onWidgetMode((mode) => applyMode(mode, false));
window.board.onWidgetClickThrough?.((enabled) => {
  const lock = $('w-lock');
  if (lock) lock.hidden = !enabled;
  document.body.classList.toggle('is-locked', Boolean(enabled));
});
window.board.onError(() => {
  $('pulse').classList.remove('is-running');
  $('pulse-mini').classList.remove('is-running');
});

window.board.get().then((payload) => {
  if (payload) render(payload);
});

// 初始化时对齐主进程当前的尺寸档。
window.board.getWidgetState?.().then((state) => {
  if (!state) return;
  applyMode(state.mode, false);
});
