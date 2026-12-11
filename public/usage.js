/**
 * 用量视图：Token / 成本 / 缓存命中 / 延迟 / 上下文占用 / 活动热力图。
 *
 * 独立模块，主视图切到"用量"时挂载，切回"实时"时卸载。
 * 图表全部用 canvas 手绘，与看板整体风格保持一致。
 */
import { logoHtml } from './logos.js';

/* ------------------------------ 格式化工具 ------------------------------ */

export function formatTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function formatUsd(value) {
  const n = Number(value) || 0;
  if (n === 0) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 100) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(0)}`;
}

export function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60_000)}m${Math.round((n % 60_000) / 1000)}s`;
}

function escapeText(value) {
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

function alpha(hex, a) {
  const value = String(hex).replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const num = parseInt(full, 16);
  if (!Number.isFinite(num)) return `rgba(91, 140, 255, ${a})`;
  return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${a})`;
}

/* ------------------------------ 画布工具 ------------------------------ */

function setupCanvas(canvas) {
  if (!canvas) return null;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return null;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

/** 环形图（Token 构成）。 */
function drawDonut(canvas, slices) {
  const box = setupCanvas(canvas);
  if (!box) return;
  const { ctx, width, height } = box;
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) / 2 - 8;
  const inner = radius * 0.62;

  if (total <= 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = radius - inner;
    ctx.stroke();
    return;
  }

  let angle = -Math.PI / 2;
  for (const slice of slices) {
    if (slice.value <= 0) continue;
    const span = (slice.value / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, angle, angle + span);
    ctx.arc(cx, cy, inner, angle + span, angle, true);
    ctx.closePath();
    const grad = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
    grad.addColorStop(0, slice.color);
    grad.addColorStop(1, alpha(slice.color, 0.55));
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(8,11,18,0.9)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    angle += span;
  }

  ctx.beginPath();
  ctx.arc(cx, cy, inner - 1, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(7,9,16,0.72)';
  ctx.fill();
}

/** 柱状图（每日趋势）。 */
function drawBars(canvas, bars, color = '#5b8cff') {
  const box = setupCanvas(canvas);
  if (!box) return;
  const { ctx, width, height } = box;
  if (!bars.length) return;
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  const gap = 3;
  const slot = width / bars.length;
  const barWidth = Math.max(2, slot - gap);
  const base = height - 16;

  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';

  bars.forEach((bar, index) => {
    const h = Math.max(2, (bar.value / max) * (base - 6));
    const x = index * slot + (slot - barWidth) / 2;
    const y = base - h;
    const grad = ctx.createLinearGradient(0, y, 0, base);
    grad.addColorStop(0, alpha(color, 0.95));
    grad.addColorStop(1, alpha(color, 0.22));
    ctx.fillStyle = grad;
    roundRect(ctx, x, y, barWidth, h, Math.min(3, barWidth / 2));
    ctx.fill();

    if (index % Math.ceil(bars.length / 8) === 0 || index === bars.length - 1) {
      ctx.fillStyle = 'rgba(152,161,184,0.75)';
      ctx.fillText(bar.label, x + barWidth / 2, height - 3);
    }
  });
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/* ------------------------------ 视图主体 ------------------------------ */

/** 热力图显示的周数（一年）。与 server/collectors/usage.js 的截取窗口一致。 */
const HEAT_WEEKS = 52;

const TOKEN_SLICES = [
  { key: 'cacheRead', label: '缓存读取', color: '#a78bfa' },
  { key: 'input', label: '输入', color: '#5b8cff' },
  { key: 'output', label: '输出', color: '#34d399' },
  { key: 'cacheWrite', label: '缓存写入', color: '#fbbf24' },
  { key: 'reasoning', label: '推理', color: '#fb7185' },
];

export function createUsageView(root) {
  root.innerHTML = `
    <section class="usage-view">
      <div class="usage-kpis" id="usage-kpis"></div>
      <div class="usage-grid">
        <article class="usage-card usage-span-5">
          <header class="usage-card-head">
            <h3>Token 构成</h3>
            <span class="usage-card-sub" id="usage-total-hint">—</span>
          </header>
          <div class="usage-donut-wrap">
            <canvas class="usage-donut" id="usage-donut"></canvas>
            <ul class="usage-legend" id="usage-legend"></ul>
          </div>
        </article>

        <article class="usage-card usage-span-7">
          <header class="usage-card-head">
            <h3>每日 Token 趋势</h3>
            <span class="usage-card-sub" id="usage-trend-hint">—</span>
          </header>
          <canvas class="usage-bars" id="usage-bars"></canvas>
        </article>

        <article class="usage-card usage-span-12">
          <header class="usage-card-head">
            <h3>活动热力图</h3>
            <div class="usage-card-tools">
              <span class="usage-card-sub">近 52 周 · 颜色越亮用量越大</span>
              <span class="usage-chip usage-chip-archive" id="usage-archive-chip" hidden></span>
            </div>
          </header>
          <div class="usage-heatmap" id="usage-heatmap"></div>
        </article>

        <article class="usage-card usage-span-12">
          <header class="usage-card-head">
            <h3>分维度明细</h3>
            <div class="usage-card-tools">
              <div class="usage-seg" id="usage-detail-seg">
                <button type="button" data-dim="tool" class="is-active">AI Agent</button>
                <button type="button" data-dim="model">模型</button>
              </div>
              <span class="usage-card-sub" id="usage-detail-hint">—</span>
            </div>
          </header>
          <div class="usage-table-wrap">
            <table class="usage-table" id="usage-detail-table">
              <thead>
                <tr>
                  <th class="col-name">名称</th>
                  <th class="col-bar">Token 构成</th>
                  <th class="col-num">总量</th>
                  <th class="col-num">占比</th>
                  <th class="col-num">调用</th>
                  <th class="col-num">成本</th>
                  <th class="col-num">活跃天</th>
                  <th class="col-num">平均延迟</th>
                </tr>
              </thead>
              <tbody id="usage-detail-body"></tbody>
            </table>
          </div>
          <p class="usage-note" id="usage-detail-note"></p>
        </article>

        <article class="usage-card usage-span-4">
          <header class="usage-card-head">
            <h3>按工具分摊</h3>
            <span class="usage-card-sub" id="usage-tool-hint">—</span>
          </header>
          <ul class="usage-list" id="usage-by-tool"></ul>
        </article>

        <article class="usage-card usage-span-4">
          <header class="usage-card-head">
            <h3>按模型分摊</h3>
            <span class="usage-card-sub" id="usage-model-hint">—</span>
          </header>
          <ul class="usage-list" id="usage-by-model"></ul>
        </article>

        <article class="usage-card usage-span-4">
          <header class="usage-card-head">
            <h3>最烧钱的会话</h3>
            <span class="usage-card-sub" id="usage-session-hint">—</span>
          </header>
          <ul class="usage-list usage-list-scroll" id="usage-by-session"></ul>
        </article>

        <article class="usage-card usage-span-6">
          <header class="usage-card-head">
            <h3>响应延迟</h3>
            <span class="usage-card-sub" id="usage-latency-hint">—</span>
          </header>
          <div class="usage-metrics" id="usage-latency"></div>
          <div class="usage-dist" id="usage-latency-dist"></div>
        </article>

        <article class="usage-card usage-span-6">
          <header class="usage-card-head">
            <h3>上下文占用</h3>
            <span class="usage-card-sub" id="usage-context-hint">—</span>
          </header>
          <ul class="usage-list usage-list-scroll" id="usage-context"></ul>
        </article>
      </div>
    </section>`;

  const el = {
    kpis: root.querySelector('#usage-kpis'),
    donut: root.querySelector('#usage-donut'),
    legend: root.querySelector('#usage-legend'),
    bars: root.querySelector('#usage-bars'),
    heatmap: root.querySelector('#usage-heatmap'),
    byTool: root.querySelector('#usage-by-tool'),
    byModel: root.querySelector('#usage-by-model'),
    bySession: root.querySelector('#usage-by-session'),
    latency: root.querySelector('#usage-latency'),
    latencyDist: root.querySelector('#usage-latency-dist'),
    context: root.querySelector('#usage-context'),
    totalHint: root.querySelector('#usage-total-hint'),
    trendHint: root.querySelector('#usage-trend-hint'),
    toolHint: root.querySelector('#usage-tool-hint'),
    modelHint: root.querySelector('#usage-model-hint'),
    sessionHint: root.querySelector('#usage-session-hint'),
    latencyHint: root.querySelector('#usage-latency-hint'),
    contextHint: root.querySelector('#usage-context-hint'),
    archiveChip: root.querySelector('#usage-archive-chip'),
    detailSeg: root.querySelector('#usage-detail-seg'),
    detailBody: root.querySelector('#usage-detail-body'),
    detailHint: root.querySelector('#usage-detail-hint'),
    detailNote: root.querySelector('#usage-detail-note'),
  };

  /** 明细表的当前维度：tool（AI Agent）/ model（模型）。 */
  let detailDim = 'tool';
  /** 最近一次数据，切换维度时直接重绘，不必等下一轮轮询。 */
  let lastUsage = null;
  let lastTools = [];

  function renderKpis(data) {
    const { totals, cost, cacheHitRate, burn } = data;
    const cards = [
      {
        label: '累计 Token',
        value: formatTokens(totals.total),
        hint: `${(totals.calls || 0).toLocaleString('zh-CN')} 次调用`,
        tone: 'accent',
      },
      {
        label: '估算成本',
        value: formatUsd(cost.usd),
        hint: cost.unpricedTokens > 0 ? '部分模型无价' : '按官方单价推算',
        tone: 'violet',
      },
      {
        label: '缓存命中率',
        value: `${(cacheHitRate * 100).toFixed(1)}%`,
        hint: `缓存读 ${formatTokens(totals.cacheRead)}`,
        tone: 'running',
      },
      {
        label: '近 1 小时',
        value: formatTokens(burn.last1h),
        hint: `约 ${formatTokens(burn.perMinute)} token/分`,
        tone: 'active',
      },
      {
        label: '近 24 小时',
        value: formatTokens(burn.last24h),
        hint: '滚动 24h 窗口',
        tone: 'idle',
      },
      {
        label: '推理 Token',
        value: formatTokens(totals.reasoning),
        hint: '思考过程消耗',
        tone: 'error',
      },
    ];
    /*
     * 增量更新：骨架只建一次，之后只改文字。
     *
     * 之前每次都重写 innerHTML，而 .usage-kpi 带 card-rise 入场动画
     * （从下方 14px 升起），新建节点会重播一遍 —— 用量数据每 1.5 秒
     * 推一次，整行 KPI 就跟着上下抖一次。
     */
    if (el.kpis.children.length !== cards.length) {
      el.kpis.innerHTML = cards
        .map(
          (card) => `
        <article class="usage-kpi" data-tone="${card.tone}">
          <span class="usage-kpi-label">${card.label}</span>
          <strong class="usage-kpi-value"></strong>
          <span class="usage-kpi-hint"></span>
        </article>`,
        )
        .join('');
    }
    cards.forEach((card, index) => {
      const node = el.kpis.children[index];
      if (!node) return;
      if (node.dataset.tone !== card.tone) node.dataset.tone = card.tone;
      const value = node.querySelector('.usage-kpi-value');
      const hint = node.querySelector('.usage-kpi-hint');
      // 只在内容真的变了才写 DOM，避免打断 hover 过渡与文本选中
      if (value && value.textContent !== card.value) value.textContent = card.value;
      if (hint && hint.textContent !== card.hint) hint.textContent = card.hint;
    });
  }

  function renderComposition(data) {
    const { totals } = data;
    const slices = TOKEN_SLICES.map((slice) => ({
      ...slice,
      value: totals[slice.key] || 0,
    }));
    drawDonut(el.donut, slices);
    const total = totals.total || 1;
    el.legend.innerHTML = slices
      .map(
        (slice) => `
        <li>
          <i style="background:${slice.color};box-shadow:0 0 8px ${alpha(slice.color, 0.6)}"></i>
          <span>${slice.label}</span>
          <b>${formatTokens(slice.value)}</b>
          <em>${((slice.value / total) * 100).toFixed(1)}%</em>
        </li>`,
      )
      .join('');
    el.totalHint.textContent = `合计 ${formatTokens(totals.total)}`;
  }

  function renderTrend(data) {
    const days = data.byDay || [];
    const bars = days.slice(-30).map((day) => ({
      label: day.day.slice(5).replace('-', '/'),
      value: day.total,
    }));
    drawBars(el.bars, bars);
    const peak = days.reduce((max, day) => Math.max(max, day.total), 0);
    el.trendHint.textContent = days.length
      ? `${days.length} 天有记录 · 峰值 ${formatTokens(peak)}`
      : '暂无数据';
  }

  function renderHeatmap(data) {
    const days = data.heatmap || [];
    if (!days.length) {
      el.heatmap.innerHTML = '<div class="usage-empty">还没有历史用量记录</div>';
      return;
    }
    const max = Math.max(...days.map((day) => day.total), 1);
    const map = new Map(days.map((day) => [day.day, day.total]));

    /*
     * 以「今天」为锚点铺满 52 整周（一年），与后端按 now 截取的口径一致。
     * 之前用"最后一条记录的日期"作终点，超过两周没用量时右侧会空一大片，
     * 列数也会在 26/27 之间跳。
     */
    const today = new Date(data.generatedAt || Date.now());
    today.setHours(0, 0, 0, 0);
    const end = new Date(today);
    end.setDate(end.getDate() + (6 - end.getDay())); // 本周末（周六）
    const start = new Date(end);
    start.setDate(start.getDate() - (HEAT_WEEKS * 7 - 1)); // 52 周前的周日

    const cells = [];
    for (let w = 0; w < HEAT_WEEKS; w += 1) {
      const column = [];
      for (let d = 0; d < 7; d += 1) {
        const date = new Date(start);
        date.setDate(start.getDate() + w * 7 + d);
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
          date.getDate(),
        ).padStart(2, '0')}`;
        const value = map.get(key);
        const level =
          value === undefined ? -1 : value === 0 ? 0 : Math.min(4, Math.ceil((value / max) * 4));
        column.push(
          `<i class="hm-cell" data-level="${level}" title="${key} · ${
            value === undefined ? '无记录' : formatTokens(value)
          }"></i>`,
        );
      }
      cells.push(`<div class="hm-col">${column.join('')}</div>`);
    }
    el.heatmap.innerHTML = `
      <div class="hm-grid">${cells.join('')}</div>
      <div class="hm-scale">少 <i class="hm-cell" data-level="0"></i><i class="hm-cell" data-level="1"></i><i class="hm-cell" data-level="2"></i><i class="hm-cell" data-level="3"></i><i class="hm-cell" data-level="4"></i> 多</div>`;
  }

  /**
   * 归档徽标：告诉用户历史已经被落盘保存，
   * Claude Code / CodeBuddy 清理会话日志后统计依然在。
   */
  function renderArchive(data) {
    const info = data.archive;
    if (!el.archiveChip) return;
    if (!info || !info.days) {
      el.archiveChip.hidden = true;
      return;
    }
    const oldest = info.oldest ? info.oldest.slice(2).replace(/-/g, '/') : '';
    el.archiveChip.hidden = false;
    el.archiveChip.innerHTML = `<b>已归档 ${info.days} 天</b><span>自 ${oldest} 起 · 日志被清理也不丢历史</span>`;
    el.archiveChip.title = `归档文件：${info.file}`;
  }

  function barRow({ name, sub, total, cost, share, accent, logo }) {
    return `
      <li>
        ${logo || ''}
        <div class="usage-row-main">
          <span class="usage-row-title">${name}</span>
          <span class="usage-row-sub">${sub}</span>
          <div class="usage-row-bar"><i style="width:${(share * 100).toFixed(1)}%;background:${
            accent || '#5b8cff'
          }"></i></div>
        </div>
        <div class="usage-row-num">
          <b>${formatTokens(total)}</b>
          <em>${cost === null ? '无价' : formatUsd(cost)}</em>
        </div>
      </li>`;
  }

  function renderByTool(data, tools) {
    const rows = data.byTool || [];
    const max = Math.max(...rows.map((row) => row.total), 1);
    const total = rows.reduce((sum, row) => sum + row.total, 0);
    el.byTool.innerHTML =
      rows.length === 0
        ? '<div class="usage-empty">暂无用量数据</div>'
        : rows
            .map((row) => {
              const tool = tools.find((item) => item.id === row.tool);
              return barRow({
                logo: logoHtml(row.tool, {
                  label: tool?.label || row.tool,
                  accent: tool?.accent,
                  size: 22,
                }),
                name: escapeText(tool?.label || row.tool),
                sub: `${(row.usage.calls || 0).toLocaleString('zh-CN')} 次调用`,
                total: row.total,
                cost: row.costBasis === 'unpriced' ? null : row.costUsd,
                share: row.total / max,
                accent: tool?.accent || '#5b8cff',
              });
            })
            .join('');
    el.toolHint.textContent = total ? `合计 ${formatTokens(total)}` : '—';
  }

  function renderByModel(data, tools) {
    // 用 byModelAgg（按模型跨 Agent 合并），避免同一模型在多个 Agent 下重复出现。
    const rows = data.byModelAgg || [];
    const max = Math.max(...rows.map((row) => row.total), 1);
    el.byModel.innerHTML =
      rows.length === 0
        ? '<div class="usage-empty">暂无用量数据</div>'
        : rows
            .slice(0, 12)
            .map((row) => {
              const usedBy = (row.tools || [])
                .map((item) => {
                  const tool = tools.find((t) => t.id === item.tool);
                  return tool?.label || item.tool;
                })
                .join('、');
              return barRow({
                name: escapeText(row.model),
                sub: usedBy
                  ? `用于 ${escapeText(usedBy)}`
                  : row.costBasis === 'unpriced'
                    ? '无定价'
                    : `按 ${escapeText(row.priceKey)} 计费`,
                total: row.total,
                cost: row.costBasis === 'unpriced' ? null : row.costUsd,
                share: row.total / max,
                accent: '#b07cff',
              });
            })
            .join('');
    el.modelHint.textContent = `${rows.length} 个模型`;
  }

  function renderBySession(data, tools) {
    const rows = data.bySession || [];
    el.bySession.innerHTML =
      rows.length === 0
        ? '<div class="usage-empty">暂无会话用量</div>'
        : rows
            .slice(0, 24)
            .map((row) => {
              const tool = tools.find((item) => item.id === row.tool);
              return `
              <li class="usage-session">
                ${logoHtml(row.tool, { label: tool?.label, accent: tool?.accent, size: 18 })}
                <div class="usage-row-main">
                  <span class="usage-row-title">${escapeText(row.title || row.id)}</span>
                  <span class="usage-row-sub">${escapeText(row.model || '')} · ${escapeText(
                    tool?.label || row.tool,
                  )}</span>
                </div>
                <div class="usage-row-num">
                  <b>${formatTokens(row.total)}</b>
                  <em>${row.costBasis === 'unpriced' ? '无价' : formatUsd(row.costUsd)}</em>
                </div>
              </li>`;
            })
            .join('');
    el.sessionHint.textContent = `${rows.length} 个会话`;
  }

  function renderLatency(data) {
    const { latency } = data;
    if (!latency.count) {
      el.latency.innerHTML = '<div class="usage-empty">暂无延迟样本</div>';
      el.latencyHint.textContent = '—';
      return;
    }
    const metrics = [
      { label: '样本数', value: latency.count.toLocaleString('zh-CN'), tone: '#5b8cff' },
      { label: '首字延迟均值', value: formatDuration(latency.avgTtft), tone: '#fbbf24' },
      { label: '首字延迟 P90', value: formatDuration(latency.p90Ttft), tone: '#fb7185' },
      { label: '整轮耗时均值', value: formatDuration(latency.avgDuration), tone: '#34d399' },
      { label: '整轮耗时 P90', value: formatDuration(latency.p90Duration), tone: '#a78bfa' },
    ];
    el.latency.innerHTML = metrics
      .map(
        (metric) => `
        <div class="usage-metric" style="--metric-tone:${metric.tone}">
          <span>${metric.label}</span>
          <b>${metric.value}</b>
        </div>`,
      )
      .join('');
    el.latencyHint.textContent = '来自助手响应耗时';
    renderLatencyDist(latency.samples || []);
  }

  /** 整轮耗时分布：把「时间花在哪儿」摊开成直方图。 */
  function renderLatencyDist(samples) {
    if (!el.latencyDist) return;
    const valid = samples.filter((item) => (item.duration || 0) > 0);
    if (!valid.length) {
      el.latencyDist.innerHTML = '';
      return;
    }
    const buckets = [
      { label: '<1s', min: 0, max: 1000, tone: '#34d399' },
      { label: '1–3s', min: 1000, max: 3000, tone: '#5b8cff' },
      { label: '3–8s', min: 3000, max: 8000, tone: '#a78bfa' },
      { label: '8–20s', min: 8000, max: 20000, tone: '#fbbf24' },
      { label: '20–60s', min: 20000, max: 60000, tone: '#fb923c' },
      { label: '>60s', min: 60000, max: Infinity, tone: '#fb7185' },
    ];
    const counts = buckets.map(() => 0);
    for (const item of valid) {
      const duration = item.duration;
      const index = buckets.findIndex((b) => duration >= b.min && duration < b.max);
      if (index >= 0) counts[index] += 1;
    }
    const peak = Math.max(...counts, 1);
    const median = [...valid]
      .map((item) => item.duration)
      .sort((a, b) => a - b)[Math.floor(valid.length / 2)];

    // 百分比用「最大余数法」取整，保证各行合计正好 100%。
    const raw = counts.map((count) => (count / valid.length) * 100);
    const percents = raw.map((value) => Math.floor(value));
    let remainder = 100 - percents.reduce((sum, value) => sum + value, 0);
    raw
      .map((value, index) => ({ index, frac: value - Math.floor(value) }))
      .sort((a, b) => b.frac - a.frac)
      .forEach((item) => {
        if (remainder <= 0) return;
        percents[item.index] += 1;
        remainder -= 1;
      });

    const rows = buckets
      .map((bucket, index) => {
        const count = counts[index];
        return `
        <div class="usage-dist-row">
          <span class="usage-dist-label">${bucket.label}</span>
          <span class="usage-dist-track"><i class="usage-dist-fill" style="width:${(
            (count / peak) *
            100
          ).toFixed(1)}%;--dist-tone:${bucket.tone}"></i></span>
          <span class="usage-dist-num">${count} · ${percents[index]}%</span>
        </div>`;
      })
      .join('');

    el.latencyDist.innerHTML = `
      <div class="usage-dist-head">
        <span>整轮耗时分布</span>
        <span>最近 ${valid.length} 次 · 中位 ${formatDuration(median)}</span>
      </div>
      ${rows}`;
  }

  function renderContext(data, tools) {
    const rows = data.context || [];
    if (!rows.length) {
      el.context.innerHTML = '<div class="usage-empty">暂无上下文占用数据</div>';
      el.contextHint.textContent = '—';
      return;
    }
    const CATEGORY_LABEL = {
      systemprompt: '系统提示',
      conversation: '对话',
      messages: '消息',
      tools: '工具定义',
      mcp: 'MCP',
      skills: '技能',
      memory: '记忆',
      other: '其他',
    };
    el.context.innerHTML = rows
      .map((row) => {
        const tool = tools.find((item) => item.id === row.tool);
        const parts = Object.entries(row.byCategory || {})
          .sort((a, b) => b[1] - a[1])
          .map(
            ([key, value]) =>
              `<i style="background:${categoryColor(key)}" title="${CATEGORY_LABEL[key] || key}: ${formatTokens(
                value,
              )}"></i>`,
          )
          .join('');
        const pct = row.window ? Math.min(100, (row.tokens / row.window) * 100) : null;
        return `
        <li class="usage-ctx">
          ${logoHtml(row.tool, { label: tool?.label, accent: tool?.accent, size: 18 })}
          <div class="usage-row-main">
            <span class="usage-row-title">${escapeText(row.title || row.id)}</span>
            <span class="usage-row-sub">${escapeText(tool?.label || row.tool)}${
              pct !== null ? ` · 占上下文 ${pct.toFixed(0)}%` : ''
            }</span>
            <div class="usage-ctx-bar">${parts}</div>
          </div>
          <div class="usage-row-num">
            <b>${formatTokens(row.tokens)}</b>
            <em>${row.window ? `/${formatTokens(row.window)}` : ''}</em>
          </div>
        </li>`;
      })
      .join('');
    el.contextHint.textContent = `${rows.length} 个会话`;
  }

  function categoryColor(key) {
    const map = {
      systemprompt: '#5b8cff',
      conversation: '#34d399',
      messages: '#a78bfa',
      tools: '#fbbf24',
      mcp: '#fb7185',
      skills: '#22d3ee',
      memory: '#c084fc',
      other: '#64748b',
    };
    return map[String(key).toLowerCase()] || '#64748b';
  }

  /* --------------------------- 分维度明细 --------------------------- */

  /** Token 构成堆叠条：输入 / 输出 / 缓存读 / 缓存写。 */
  const COMPOSITION_PARTS = [
    { key: 'input', label: '输入', color: '#5b8cff' },
    { key: 'output', label: '输出', color: '#34d399' },
    { key: 'cacheRead', label: '缓存读', color: '#a78bfa' },
    { key: 'cacheWrite', label: '缓存写', color: '#fbbf24' },
  ];

  function compositionBar(usage, total) {
    const pieces = COMPOSITION_PARTS.map((part) => {
      const value = Number(usage?.[part.key]) || 0;
      if (value <= 0) return '';
      const width = total > 0 ? (value / total) * 100 : 0;
      return `<i style="width:${width.toFixed(2)}%;background:${part.color}" title="${part.label}: ${formatTokens(
        value,
      )}"></i>`;
    }).join('');
    const hint = COMPOSITION_PARTS.map(
      (part) => `${part.label} ${formatTokens(Number(usage?.[part.key]) || 0)}`,
    ).join(' · ');
    return `<span class="usage-comp" title="${hint}">${pieces}</span>`;
  }

  /** 把明细数据整理成统一的一行行。 */
  function detailRows(data, tools) {
    if (detailDim === 'model') {
      return (data.byModelAgg || []).map((row) => {
        const usedBy = (row.tools || [])
          .map((item) => {
            const tool = tools.find((t) => t.id === item.tool);
            return tool?.label || item.tool;
          })
          .join('、');
        return {
          key: row.model,
          name: row.model,
          logo: '',
          accent: '#b07cff',
          usage: row.usage,
          total: row.total,
          calls: Number(row.usage?.calls) || 0,
          cost: row.costBasis === 'unpriced' ? null : row.costUsd,
          activeDays: row.activeDays || 0,
          latency: row.latency,
          note: usedBy ? `用于 ${usedBy}` : '',
        };
      });
    }

    return (data.byTool || []).map((row) => {
      const tool = tools.find((item) => item.id === row.tool);
      return {
        key: row.tool,
        name: tool?.label || row.tool,
        logo: logoHtml(row.tool, {
          label: tool?.label || row.tool,
          accent: tool?.accent,
          size: 20,
        }),
        accent: tool?.accent || '#5b8cff',
        usage: row.usage,
        total: row.total,
        calls: Number(row.usage?.calls) || 0,
        cost: row.costBasis === 'unpriced' ? null : row.costUsd,
        activeDays: row.activeDays || 0,
        latency: row.latency,
        note: '',
      };
    });
  }

  function renderDetail(data, tools) {
    const rows = detailRows(data, tools);
    const grand = rows.reduce((sum, row) => sum + row.total, 0);

    el.detailBody.innerHTML =
      rows.length === 0
        ? '<tr><td colspan="8" class="usage-empty">暂无用量数据</td></tr>'
        : rows
            .map((row) => {
              const share = grand > 0 ? row.total / grand : 0;
              const latencyText = row.latency?.count
                ? formatDuration(row.latency.avgDuration)
                : '—';
              const latencyTitle = row.latency?.count
                ? `${row.latency.count} 次请求 · 平均 ${formatDuration(
                    row.latency.avgDuration,
                  )} · P90 ${formatDuration(row.latency.p90Duration)} · 首字 ${formatDuration(
                    row.latency.avgTtft,
                  )}`
                : '暂无延迟样本';
              return `
                <tr>
                  <td class="col-name">
                    ${row.logo || ''}
                    <span class="usage-cell-name" title="${escapeText(row.name)}">${escapeText(
                      row.name,
                    )}</span>
                    ${row.note ? `<span class="usage-cell-sub">${escapeText(row.note)}</span>` : ''}
                  </td>
                  <td class="col-bar">${compositionBar(row.usage, row.total)}</td>
                  <td class="col-num"><b>${formatTokens(row.total)}</b></td>
                  <td class="col-num">
                    <span class="usage-share">
                      <i style="width:${(share * 100).toFixed(1)}%;background:${row.accent}"></i>
                    </span>
                    <em>${(share * 100).toFixed(1)}%</em>
                  </td>
                  <td class="col-num">${row.calls.toLocaleString('zh-CN')}</td>
                  <td class="col-num">${row.cost === null ? '无价' : formatUsd(row.cost)}</td>
                  <td class="col-num">${row.activeDays || '—'}</td>
                  <td class="col-num" title="${escapeText(latencyTitle)}">${latencyText}</td>
                </tr>`;
            })
            .join('');

    el.detailHint.textContent = grand
      ? `${rows.length} 项 · 合计 ${formatTokens(grand)}`
      : '—';
    el.detailNote.textContent =
      detailDim === 'model'
        ? '同一模型跨 AI Agent 已合并计数，"用于"列出调用它的 Agent。活跃天按最多 400 天的用量归档统计，日志被清理也不影响；平均延迟只覆盖最近若干次请求样本，不是全量延迟。'
        : '每个 AI Agent 的 token 构成与开销。活跃天按最多 400 天的用量归档统计，日志被清理也不影响；平均延迟只覆盖最近若干次请求样本，不是全量延迟。';
  }

  /** 维度切换：AI Agent ↔ 模型。 */
  el.detailSeg?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-dim]');
    if (!button) return;
    const dim = button.dataset.dim;
    if (dim === detailDim) return;
    detailDim = dim;
    for (const item of el.detailSeg.querySelectorAll('button[data-dim]')) {
      item.classList.toggle('is-active', item.dataset.dim === detailDim);
    }
    if (lastUsage) renderDetail(lastUsage, lastTools);
  });

  function update(data, tools = []) {
    if (!data) return;
    lastUsage = data;
    lastTools = tools;
    renderKpis(data);
    renderComposition(data);
    renderTrend(data);
    renderHeatmap(data);
    renderArchive(data);
    renderByTool(data, tools);
    renderByModel(data, tools);
    renderDetail(data, tools);
    renderBySession(data, tools);
    renderLatency(data);
    renderContext(data, tools);
  }

  function redraw(data, tools = []) {
    if (!data) return;
    drawDonut(el.donut, TOKEN_SLICES.map((slice) => ({ ...slice, value: data.totals[slice.key] || 0 })));
    const days = data.byDay || [];
    drawBars(
      el.bars,
      days.slice(-30).map((day) => ({ label: day.day.slice(5).replace('-', '/'), value: day.total })),
    );
    void tools;
  }

  /**
   * 只刷新跟工具清单相关的部分。
   *
   * 用量视图和实时视图共用一份快照，但快照到达晚于用量数据，
   * 早期渲染拿不到工具标签（会退化成 id）。快照补齐后调用这里重绘即可，
   * 不必重拉用量数据，也不必重画 canvas。
   */
  function refreshTools(tools = []) {
    lastTools = tools;
    if (!lastUsage) return;
    renderByTool(lastUsage, tools);
    renderByModel(lastUsage, tools);
    renderDetail(lastUsage, tools);
  }

  return { update, redraw, refreshTools, root };
}
