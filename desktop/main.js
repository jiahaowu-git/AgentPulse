/**
 * AgentPulse · 桌面外壳
 *
 * 组成：
 *   - 主窗口：完整看板（宽屏）
 *   - 悬浮窗：始终置顶的迷你实时视图，可拖动 / 可穿透 / 可收起
 *   - 系统托盘：主窗口、悬浮窗、开机自启、退出
 *
 * 服务端复用逻辑：优先连上已经在跑的服务；没有就自己拉起一个子进程。
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, nativeImage, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/**
 * 资源根目录。
 *
 * 开发态：desktop/ 的上一级就是项目根，server/ 与 public/ 都在项目里。
 * 打包态：server/ 与 public/ 被复制到 resources/ 下（asar 里的 .js 无法被 Node 直接执行），
 *         所以统一走 process.resourcesPath。
 */
const PACKAGED = app.isPackaged;
const ROOT = PACKAGED ? process.resourcesPath : path.resolve(__dirname, '..');
/** 品牌 logo 的绝对 base URL（渲染进程用，preload 同步取）。 */
const LOGO_BASE = `${pathToFileURL(path.join(ROOT, 'public', 'logos')).href}/`;
const PORT = Number(process.env.BOARD_PORT) || 5178;
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;
const WIDGET_ONLY = process.argv.includes('--widget-only');
const WIDGET_W = 344;
const WIDGET_H = 282;

/** 悬浮窗尺寸档位：普通 / 迷你。 */
const WIDGET_MODES = {
  full: { width: WIDGET_W, height: WIDGET_H, label: '普通' },
  mini: { width: 214, height: 60, label: '迷你' },
};
let widgetMode = 'full';
/** 用户是否主动隐藏过悬浮窗：主窗口关闭后据此决定要不要自动恢复。 */
let widgetUserHidden = false;
/** 用户拖出来的位置；null 表示还没拖过，仍按默认右下角停靠。 */
let widgetPos = null;
let widgetClickThrough = false;
let widgetStateTimer = null;

/** 悬浮窗状态的落盘位置（userData 下，随应用卸载策略保留）。 */
function widgetStateFile() {
  return path.join(app.getPath('userData'), 'widget-state.json');
}

/** 读取上次的窗口位置 / 尺寸档 / 穿透态。 */
function loadWidgetState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(widgetStateFile(), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return;
    if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      widgetPos = { x: Math.round(parsed.x), y: Math.round(parsed.y) };
    }
    if (typeof parsed.mode === 'string' && WIDGET_MODES[parsed.mode]) widgetMode = parsed.mode;
    if (typeof parsed.userHidden === 'boolean') widgetUserHidden = parsed.userHidden;
    if (typeof parsed.clickThrough === 'boolean') widgetClickThrough = parsed.clickThrough;
  } catch {
    /* 首次运行没有该文件 */
  }
}

/** 写入状态文件（同步，体积极小）。 */
function saveWidgetState() {
  try {
    fs.mkdirSync(path.dirname(widgetStateFile()), { recursive: true });
    fs.writeFileSync(
      widgetStateFile(),
      JSON.stringify({
        x: widgetPos?.x ?? null,
        y: widgetPos?.y ?? null,
        mode: widgetMode,
        userHidden: widgetUserHidden,
        clickThrough: widgetClickThrough,
      }),
      'utf8',
    );
  } catch {
    /* 写不进去不影响使用 */
  }
}

/** 拖放等高频操作后防抖落盘。 */
function scheduleSaveWidgetState() {
  if (widgetStateTimer) clearTimeout(widgetStateTimer);
  widgetStateTimer = setTimeout(() => {
    widgetStateTimer = null;
    saveWidgetState();
  }, 400);
}

/** 把坐标限制在显示器工作区内，避免窗口跑到屏幕外面找不回来。 */
function clampToWorkArea(x, y, width, height) {
  const { screen } = require('electron');
  const display = screen.getDisplayNearestPoint({ x, y });
  const area = display.workArea;
  return {
    x: Math.min(Math.max(x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(y, area.y), area.y + area.height - height),
  };
}
/* ------------------------------ 服务端管理 ------------------------------ */

let serverProcess = null;

function fetchJson(url, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * 探测 5178 上是否真的是本服务。
 *
 * 只判断端口通不通是不够的：别的程序占用同一端口时，
 * 看板会静默连上一个不相干的服务，界面永远空着。
 */
async function isServerAlive() {
  try {
    const payload = await fetchJson(`${BASE}/api/health`, 2500);
    return payload?.app === 'agentpulse';
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await isServerAlive()) {
    console.log(`[desktop] 复用已在运行的服务 ${BASE}`);
    return;
  }
  console.log('[desktop] 启动本地服务…');
  // 打包后 process.execPath 是应用 exe（不是 node），必须用 ELECTRON_RUN_AS_NODE
  // 让它以纯 Node 模式运行服务端脚本。
  const env = { ...process.env };
  if (PACKAGED) env.ELECTRON_RUN_AS_NODE = '1';
  serverProcess = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server', 'server.js'), '--port', String(PORT)],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  serverProcess.stdout.on('data', (chunk) => process.stdout.write(`[server] ${chunk}`));
  serverProcess.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
  serverProcess.on('exit', (code) => console.log(`[desktop] 服务退出，code=${code}`));

  for (let i = 0; i < 40; i += 1) {
    if (await isServerAlive()) {
      console.log('[desktop] 服务就绪');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.error('[desktop] 服务启动超时');
}

/* --------------------------------- 窗口 --------------------------------- */

let mainWindow = null;
let widgetWindow = null;
let tray = null;
/**
 * 主窗口是否真的在前台。
 *
 * 不用 BrowserWindow.isVisible()：它在部分 Windows 环境下对已 show 的窗口
 * 仍返回 false，导致托盘文案与启动竞态判断出错。这里用显式标记。
 */
let mainWindowShown = false;

function createMainWindow(initialHash = '') {
  const capture = process.env.BOARD_CAPTURE;
  // 截图自检可指定窗口尺寸。deviceScaleFactor 在 Windows 上不生效，
  // 真正提高清晰度的是 BOARD_CAPTURE_ZOOM（见下方 setZoomFactor）。
  const capW = Number(process.env.BOARD_CAPTURE_W) || 1440;
  const capH = Number(process.env.BOARD_CAPTURE_H) || (capture ? 1700 : 900);
  const capScale = Number(process.env.BOARD_CAPTURE_SCALE) || 0;
  mainWindow = new BrowserWindow({
    width: capW,
    height: capH,
    minWidth: 920,
    minHeight: 620,
    deviceScaleFactor: capScale,
    show: false,
    backgroundColor: '#0A0C10',
    title: 'AgentPulse',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    // 深色沉浸式标题栏：隐藏原生白色标题条，改用深色 overlay，
    // 避免 Windows 默认白标题栏和深色界面割裂。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0A0C10',
      symbolColor: '#949EAD',
      height: 52,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const hash = initialHash || (process.argv.includes('--usage') ? '#usage' : '');
  mainWindow.loadURL(`${BASE}/${hash}`);
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindowShown = true;
    hideWidgetWhileMainOpen();
  });
  mainWindow.on('show', () => {
    mainWindowShown = true;
  });
  mainWindow.on('hide', () => {
    mainWindowShown = false;
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    mainWindowShown = false;
    restoreWidgetAfterMainClose();
  });
  // 最小化时悬浮窗回来（主窗口不在眼前了），还原时再让位。
  mainWindow.on('minimize', () => {
    mainWindowShown = false;
    restoreWidgetAfterMainClose();
  });
  mainWindow.on('restore', () => {
    mainWindowShown = true;
    hideWidgetWhileMainOpen();
  });
  // 拖动期间暂停数据推送：窗口移动时浏览器要整屏重绘，
  // 这时再叠加一次全量 DOM 重建就会掉帧、不跟手。
  mainWindow.on('move', markMainDragging);
  mainWindow.on('moved', markMainDragging);
  // 外部链接走系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 开发自检：BOARD_CAPTURE=<png 路径> 时截取窗口画面后退出
  if (capture) {
    mainWindow.webContents.once('did-finish-load', async () => {
      // 数据走 SSE 推送，首次连接偶尔要几秒：等够再截，否则会截到「连接中」的空态。
      await new Promise((resolve) => setTimeout(resolve, 5000));

      // BOARD_CAPTURE_DIM=tool|model：截图前先切到指定维度，便于逐档核对。
      const dim = process.env.BOARD_CAPTURE_DIM;
      if (dim) {
        const result = await mainWindow.webContents.executeJavaScript(
          `(() => new Promise((resolve) => {
             let tries = 0;
             const tick = () => {
               const b = document.querySelector('#usage-detail-seg button[data-dim="${dim}"]');
               if (b) {
                 b.click();
                 setTimeout(() => {
                   const first = document.querySelector('#usage-detail-body .usage-cell-name');
                   resolve('clicked:' + (first ? first.textContent : 'empty'));
                 }, 400);
                 return;
               }
               if (tries++ > 60) { resolve('not-found'); return; }
               setTimeout(tick, 100);
             };
             tick();
           }))()`,
        );
        console.log(`[desktop] 维度切换 ${dim} → ${result}`);
        await new Promise((resolve) => setTimeout(resolve, 700));
      }

      // BOARD_CAPTURE_DAY=1：截图前点选热力图里最后一个有数据的日期，核对右侧明细。
      if (process.env.BOARD_CAPTURE_DAY) {
        const result = await mainWindow.webContents.executeJavaScript(
          `(() => new Promise((resolve) => {
             let tries = 0;
             const tick = () => {
               const cell = [...document.querySelectorAll('.hm-cell[data-day]')]
                 .filter((node) => Number(node.dataset.level) >= 1)
                 .pop();
               if (cell) {
                 cell.click();
                 setTimeout(() => {
                   const side = document.querySelector('#usage-heat-side');
                   resolve('clicked:' + (side ? side.textContent.replace(/\\s+/g, ' ').trim().slice(0, 90) : 'no-side'));
                 }, 400);
                 return;
               }
               if (tries++ > 60) { resolve('not-found'); return; }
               setTimeout(tick, 100);
             };
             tick();
           }))()`,
        );
        console.log(`[desktop] 热力图选中 → ${result}`);
        await new Promise((resolve) => setTimeout(resolve, 700));
      }

      /*
       * BOARD_CAPTURE_ZOOM / BOARD_CAPTURE_FOCUS：让页面原生放大后再截。
       *
       * 窗口被屏幕夹在 1920×1040，deviceScaleFactor 在 Windows 上不生效，
       * 直接放大位图只会糊。setZoomFactor 是浏览器原生缩放：
       * CSS 布局按倍数重排，像素是真实渲染出来的，推近镜头才清晰。
       */
      const capZoom = Number(process.env.BOARD_CAPTURE_ZOOM) || 1;
      /*
       * 无条件设置：zoomFactor 按 origin 持久化，上一次抓图的 1.5x 会残留到下一次，
       * 不重置的话 1x 的整页截图会悄悄变成 1.5x。
       */
      mainWindow.webContents.setZoomFactor(capZoom);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const capFocus = process.env.BOARD_CAPTURE_FOCUS;
      if (capFocus) {
        const hit = await mainWindow.webContents.executeJavaScript(
          `(() => {
             const el = document.querySelector(${JSON.stringify(capFocus)});
             if (!el) return false;
             /*
              * 滚「真正溢出的那个祖先」：实时视图由 .app 滚，用量视图由 #view-usage 滚。
              * 只滚 .app 的话，用量页的焦点截图会全部停在页面顶部。
              * 只改纵向，横向强制归零：scrollIntoView 会连带改横向偏移，
              * 放大后左侧内容就被推出画面。
              */
             let sc = el.parentElement;
             while (sc && sc !== document.body) {
               const oy = getComputedStyle(sc).overflowY;
               if ((oy === 'auto' || oy === 'scroll') && sc.scrollHeight > sc.clientHeight + 1) break;
               sc = sc.parentElement;
             }
             if (!sc || sc === document.body) sc = document.querySelector('.app');
             const r = el.getBoundingClientRect();
             const s = sc.getBoundingClientRect();
             /*
              * 滚动容器自带粘性顶栏时（实时视图的 .app 就是），
              * 元素要正好落在顶栏下面：留缝会露出上一段的尾巴，
              * 顶栏又会把元素顶部切掉一半。没有粘性顶栏时留 8px 呼吸位。
              */
             let pad = 0;
             for (const child of sc.children) {
               const cs = getComputedStyle(child);
               if (cs.position === 'sticky' && parseFloat(cs.top) === 0) {
                 pad = Math.max(pad, child.getBoundingClientRect().bottom - s.top);
               }
             }
             pad = Math.max(0, pad);
             sc.scrollTop += (r.top - s.top) - pad - (pad > 0 ? 0 : 8);
             sc.scrollLeft = 0;
             return (sc.className || sc.id || 'scroller') + ' pad=' + Math.round(pad);
           })()`,
        );
        console.log(`[desktop] 聚焦 ${capFocus} → ${hit}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      try {
        /*
         * BOARD_CAPTURE_METRICS：把关键元素的包围盒写进 JSON（图像像素坐标）。
         * 宣传片里的高亮框/标注要精确套在真实控件上，不能 eyeball。
         * 截图里 1 CSS px = devicePixelRatio 像素（缩放后即 zoomFactor）。
         */
        const metricsPath = process.env.BOARD_CAPTURE_METRICS;
        if (metricsPath) {
          const metrics = await mainWindow.webContents.executeJavaScript(
            `(() => {
               const dpr = window.devicePixelRatio || 1;
               const sels = ${JSON.stringify([
                 '.topbar', '.brand', '.brand-mark', '.brand-name', '.brand-tagline', '.view-switch', '.conn', '.clock',
                 '.ribbon', '.ribbon-bar', '.ribbon-legend', '.ribbon-item',
                 '#stats', '.stat', '.stat-value', '.stat-label', '.stat-spark',
                 '#tool-strip', '.tool-grid', '.tool-card', '.tool-name',
                 '.layout', '.panel-list', '.panel-detail', '.panel-head', '.panel-count',
                 '.filters', '.chips', '.chip', '.activity-list', '.activity',
                 '.activity-title', '.activity-status', '.activity-foot', '.panel-foot',
                 '.sysbar', '.sys-item',
                 '.usage-kpis', '.usage-grid', '.usage-card', '.usage-card-head', '.usage-card-head h3',
                 '.usage-donut-box', '.usage-legend', '#usage-bars', '#usage-heatmap', '.hm-side',
                 '.usage-table', '#usage-detail-table thead', '#usage-detail-body tr', '.usage-seg',
                 '#usage-by-tool', '#usage-by-model', '#usage-by-session', '#usage-latency',
                 '#usage-latency-dist', '#usage-context'
               ])};
               const out = [];
               for (const sel of sels) {
                 let i = 0;
                 for (const el of document.querySelectorAll(sel)) {
                   const r = el.getBoundingClientRect();
                   const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
                   out.push({
                     sel, i,
                     x: Math.round(r.left * dpr), y: Math.round(r.top * dpr),
                     w: Math.round(r.width * dpr), h: Math.round(r.height * dpr),
                     text,
                   });
                   i += 1;
                 }
               }
               return { dpr, vw: innerWidth, vh: innerHeight, out };
             })()`,
          );
          fs.writeFileSync(metricsPath, JSON.stringify(metrics));
          console.log(`[desktop] 元素坐标已保存 ${metricsPath} (${metrics.out.length} 项)`);
        }

        const image = await mainWindow.webContents.capturePage();
        fs.writeFileSync(capture, image.toPNG());
        console.log(`[desktop] 截图已保存 ${capture}`);

        // 再滚到底部截一张，方便检查长页面下半部分。
        // 页面是 flex 布局，滚动容器可能是 #view-usage，也可能退回到文档流，
        // 所以两个都推一下，并把滚动位置打到日志里便于排查。
        const probe = await mainWindow.webContents.executeJavaScript(
          `(() => {
             const view = document.querySelector('#view-usage');
             const scroller = document.scrollingElement;
             if (view) view.scrollTop = view.scrollHeight;
             if (scroller) scroller.scrollTop = scroller.scrollHeight;
             return {
               viewScrollTop: view ? view.scrollTop : -1,
               viewScrollHeight: view ? view.scrollHeight : -1,
               viewClientHeight: view ? view.clientHeight : -1,
               docScrollTop: scroller ? scroller.scrollTop : -1,
               docScrollHeight: scroller ? scroller.scrollHeight : -1,
             };
           })()`,
        );
        console.log(`[desktop] 滚动诊断 ${JSON.stringify(probe)}`);
        // 等两帧，确保滚动后的画面已经真正绘制出来。
        // 否则 capturePage() 可能拿到滚动前的旧帧（竞态，偶发）。
        await mainWindow.webContents.executeJavaScript(
          `new Promise((resolve) => {
             requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
           })`,
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        const after = await mainWindow.webContents.executeJavaScript(
          `(() => { const v = document.querySelector('#view-usage'); return v ? v.scrollTop : -1; })()`,
        );
        console.log(`[desktop] 截图前 scrollTop=${after}`);
        const bottom = await mainWindow.webContents.capturePage();
        const bottomPath = capture.replace(/\.png$/i, '-bottom.png');
        fs.writeFileSync(bottomPath, bottom.toPNG());
        console.log(`[desktop] 底部截图已保存 ${bottomPath}`);
      } catch (error) {
        console.error('[desktop] 截图失败', error.message);
      }
      app.isQuiting = true;
      app.quit();
    });
  }
}

function createWidgetWindow() {
  const initial = widgetSpec();
  // 与主窗口同一套截图自检参数；实际放大同样靠 BOARD_CAPTURE_ZOOM
  const capScale = Number(process.env.BOARD_CAPTURE_SCALE) || 0;
  widgetWindow = new BrowserWindow({
    width: initial.width,
    height: initial.height,
    deviceScaleFactor: capScale,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  widgetWindow.setAlwaysOnTop(true, 'screen-saver');
  widgetWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  widgetWindow.loadFile(path.join(__dirname, 'widget.html'));
  widgetWindow.once('ready-to-show', () => {
    // 启动竞态：主窗口可能比悬浮窗先 ready。
    // 此时主窗口已经占屏，悬浮窗不该再冒出来。
    if (isMainWindowVisible()) {
      widgetWindow.hide();
    } else if (widgetUserHidden) {
      // 上次是用户主动隐藏的，别自作主张弹回来
      widgetWindow.hide();
    } else {
      widgetWindow.showInactive();
      positionWidget();
    }
    widgetWindow.webContents.send('board:widget-mode', widgetMode);
    // 恢复穿透态
    if (widgetClickThrough) {
      widgetWindow.__clickThrough = true;
      widgetWindow.setIgnoreMouseEvents(true, { forward: true });
    }
    widgetWindow.webContents.send('board:widget-click-through', widgetClickThrough);
    refreshTrayMenu();
  });
  widgetWindow.on('closed', () => {
    widgetWindow = null;
  });

  // 开发自检：BOARD_CAPTURE=<png 路径> 时截取悬浮窗画面后退出。
  // 只在「仅悬浮窗」模式下启用，避免和主窗口抢同一个截图路径。
  const capture = WIDGET_ONLY ? process.env.BOARD_CAPTURE : '';
  if (capture) {
    widgetWindow.webContents.once('did-finish-load', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3200));
      try {
        /*
         * BOARD_CAPTURE_ZOOM：悬浮窗在宣传片里要放大展示。
         * 窗口同步放大到同样倍数，CSS 视口不变，布局一模一样，
         * 但像素是浏览器真实渲染出来的，不是位图插值。
         */
        const capZoom = Number(process.env.BOARD_CAPTURE_ZOOM) || 1;
        if (capZoom !== 1) {
          const spec = widgetSpec();
          const b = widgetWindow.getBounds();
          widgetWindow.setBounds(
            {
              x: b.x,
              y: b.y,
              width: Math.round(spec.width * capZoom),
              height: Math.round(spec.height * capZoom),
            },
            false,
          );
          widgetWindow.webContents.setZoomFactor(capZoom);
          /*
           * 缩放与窗口尺寸是两条独立的异步路径：只等固定时间会偶发
           * 「窗口已放大、页面还按 1x 排版」的错帧。轮询到视口与缩放都到位再截。
           */
          let ready = false;
          for (let i = 0; i < 40 && !ready; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            const vp = await widgetWindow.webContents.executeJavaScript(
              '({ w: innerWidth, h: innerHeight })',
            );
            ready =
              widgetWindow.webContents.getZoomFactor() === capZoom &&
              vp.w === Math.round(spec.width) &&
              vp.h === Math.round(spec.height);
          }
          console.log(`[desktop] 悬浮窗放大 ${capZoom}x 就绪=${ready}`);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        const image = await widgetWindow.webContents.capturePage();
        fs.writeFileSync(capture, image.toPNG());
        console.log(`[desktop] 悬浮窗截图已保存 ${capture}`);
      } catch (error) {
        console.error('[desktop] 悬浮窗截图失败', error.message);
      }
      app.isQuiting = true;
      app.quit();
    });
  }

  // 开发自检：--widget-selftest 时真实点击「普通 → 迷你 → 普通」并断言窗口尺寸。
  if (WIDGET_ONLY && process.argv.includes('--widget-selftest')) {
    widgetWindow.webContents.once('did-finish-load', async () => {
      const report = [];
      try {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        report.push({ step: 'initial', ...widgetSize() });

        await clickWidgetButton('btn-compact');
        await new Promise((resolve) => setTimeout(resolve, 800));
        report.push({ step: 'after-size-toggle', ...widgetSize() });

        await clickWidgetButton('btn-expand-mini');
        await new Promise((resolve) => setTimeout(resolve, 800));
        report.push({ step: 'after-expand', ...widgetSize() });

        // 拖动断言：两条路径
        //  1) sendInputEvent 合成鼠标 —— 走真实输入链路，但受实际光标位置干扰
        //  2) 合成 PointerEvent —— 位移精确可控，作为断言基准
        const before = widgetWindow.getPosition();
        await dragWidgetBy('drag-handle', 60, 40);
        const after = widgetWindow.getPosition();
        report.push({
          step: 'after-drag-input',
          dx: after[0] - before[0],
          dy: after[1] - before[1],
        });

        // 诊断：直接合成 PointerEvent，验证 JS 拖动逻辑与 IPC 链路是否通。
        const diag = await widgetWindow.webContents.executeJavaScript(
          `(() => {
             const el = document.getElementById('drag-handle');
             if (!el) return { error: 'no handle' };
             const r = el.getBoundingClientRect();
             const base = { bubbles: true, cancelable: true, pointerId: 1,
                            pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1,
                            clientX: r.left + 40, clientY: r.top + 8, screenX: 400, screenY: 400 };
             el.dispatchEvent(new PointerEvent('pointerdown', base));
             const duringDown = document.body.classList.contains('is-dragging');
             el.dispatchEvent(new PointerEvent('pointermove', { ...base, screenX: 460, screenY: 440 }));
             const duringMove = document.body.classList.contains('is-dragging');
             el.dispatchEvent(new PointerEvent('pointerup', { ...base, screenX: 460, screenY: 440 }));
             const afterUp = document.body.classList.contains('is-dragging');
             return { duringDown, duringMove, afterUp,
                      hasIpc: typeof window.board.moveWidgetDrag === 'function' };
           })()`,
        );
        report.push({ step: 'diag-pointer', ...diag });
        const afterDiag = widgetWindow.getPosition();
        const diagDx = afterDiag[0] - after[0];
        const diagDy = afterDiag[1] - after[1];
        report.push({
          step: 'after-drag-pointer',
          dx: diagDx,
          dy: diagDy,
          ok: Math.abs(diagDx - 60) <= 2 && Math.abs(diagDy - 40) <= 2,
        });
      } catch (error) {
        report.push({ step: 'error', message: error.message });
      }
      console.log(`WIDGET_SELFTEST ${JSON.stringify(report)}`);
      app.isQuiting = true;
      app.quit();
    });
  }
}

/** 当前悬浮窗尺寸与位置。 */
function widgetSize() {
  const bounds = widgetWindow.getBounds();
  return { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y };
}

/**
 * 用真实鼠标事件点击渲染进程里的某个按钮（模拟用户点击链路）。
 * 坐标由 DOM 取得，再通过 sendInputEvent 派发 mouseDown / mouseUp。
 */
async function clickWidgetButton(selector) {
  const rect = await widgetWindow.webContents.executeJavaScript(
    `(() => { const el = document.getElementById(${JSON.stringify(selector)});
       if (!el) return null; const r = el.getBoundingClientRect();
       return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  if (!rect) throw new Error(`按钮不存在: ${selector}`);
  const point = { x: Math.round(rect.x), y: Math.round(rect.y) };
  widgetWindow.webContents.sendInputEvent({
    type: 'mouseMove',
    x: point.x,
    y: point.y,
  });
  widgetWindow.webContents.sendInputEvent({
    type: 'mouseDown',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  });
  widgetWindow.webContents.sendInputEvent({
    type: 'mouseUp',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  });
}

/**
 * 模拟真实拖动：在指定元素上按下鼠标并移动指定偏移。
 *
 * 用于验证「-webkit-app-region: drag 区域是否真的能拖动窗口」，
 * 分多步派发 mouseMove，贴近真实手势。
 */
async function dragWidgetBy(selector, dx, dy) {
  const rect = await widgetWindow.webContents.executeJavaScript(
    `(() => { const el = document.getElementById(${JSON.stringify(selector)});
       if (!el) return null; const r = el.getBoundingClientRect();
       return { x: Math.round(r.left + Math.min(40, r.width / 2)),
                y: Math.round(r.top + r.height / 2) }; })()`,
  );
  if (!rect) throw new Error(`拖动区不存在: ${selector}`);
  const send = (type, x, y, extra = {}) =>
    widgetWindow.webContents.sendInputEvent({ type, x, y, ...extra });

  send('mouseMove', rect.x, rect.y);
  send('mouseDown', rect.x, rect.y, { button: 'left', clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i += 1) {
    send('mouseMove', rect.x + Math.round((dx * i) / steps), rect.y + Math.round((dy * i) / steps));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  send('mouseUp', rect.x + dx, rect.y + dy, { button: 'left', clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  return true;
}

/**
 * 摆放悬浮窗。
 *
 * 有保存过的位置就用它（并夹回工作区），否则默认停靠主屏右下角。
 * 切换尺寸不会调用这里，位置由 applyWidgetBounds 以当前中心为基准保持。
 */
function positionWidget() {
  if (!widgetWindow) return;
  const { screen } = require('electron');
  const spec = widgetSpec();
  if (widgetPos) {
    const pos = clampToWorkArea(widgetPos.x, widgetPos.y, spec.width, spec.height);
    widgetWindow.setPosition(pos.x, pos.y);
    return;
  }
  const area = screen.getPrimaryDisplay().workArea;
  widgetWindow.setPosition(
    area.x + area.width - spec.width - 18,
    area.y + area.height - spec.height - 14,
  );
}

function toggleWidget() {
  if (!widgetWindow) {
    createWidgetWindow();
    return;
  }
  // 主窗口在前台时悬浮窗保持隐藏：两块界面信息重叠，同时显示属于重复。
  if (isMainWindowVisible()) {
    widgetWindow.hide();
    return;
  }
  if (widgetWindow.isVisible()) {
    widgetWindow.hide();
    widgetUserHidden = true;
    saveWidgetState();
    refreshTrayMenu();
  } else {
    widgetWindow.showInactive();
    positionWidget();
    widgetUserHidden = false;
    saveWidgetState();
    // 窗口刚显示：立即补一次数据，别让用户先看到空面板
    pollData(true);
  }
}

/** 主窗口当前是否在前台（用显式标记，不依赖 isVisible()）。 */
function isMainWindowVisible() {
  return mainWindowShown && Boolean(mainWindow && !mainWindow.isDestroyed());
}

function showMainWindow() {
  if (!mainWindow) createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  hideWidgetWhileMainOpen();
  // 主窗口可能刚被创建，立即补一次数据
  pollData(true);
}

/**
 * 主窗口在前台时收起悬浮窗。
 *
 * 两块界面信息高度重叠，同时显示既占屏又容易让人分不清当前在看哪个。
 * 只做"临时收起"：不改变用户的显隐意愿，主窗口关掉后原样恢复。
 */
function hideWidgetWhileMainOpen() {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  widgetWindow.hide();
  console.log('[desktop] 主窗口已打开，悬浮窗自动隐藏');
  refreshTrayMenu();
}

/**
 * 主窗口关闭后恢复悬浮窗。
 * 若用户此前主动隐藏过悬浮窗（托盘或 ✕），则尊重该意图，不再自动弹出。
 */
function restoreWidgetAfterMainClose() {
  if (widgetUserHidden) {
    console.log('[desktop] 悬浮窗此前被手动隐藏，主窗口关闭后不自动恢复');
    refreshTrayMenu();
    return;
  }
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  if (widgetWindow.isVisible()) {
    refreshTrayMenu();
    return;
  }
  widgetWindow.showInactive();
  positionWidget();
  console.log('[desktop] 主窗口已关闭，悬浮窗恢复显示');
  refreshTrayMenu();
}

/* --------------------------------- 托盘 --------------------------------- */

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('AgentPulse');
  refreshTrayMenu();
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function refreshTrayMenu() {
  if (!tray) return;
  const clickThrough = widgetWindow?.__clickThrough;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => showMainWindow() },
      {
        label: isMainWindowVisible()
          ? '悬浮窗（主窗口已打开，自动隐藏）'
          : widgetWindow?.isVisible()
            ? '隐藏悬浮窗'
            : '显示悬浮窗',
        enabled: !isMainWindowVisible(),
        click: () => toggleWidget(),
      },
      {
        label: '悬浮窗尺寸',
        submenu: Object.entries(WIDGET_MODES).map(([mode, spec]) => ({
          label: `${spec.label} ${spec.width}×${spec.height}`,
          type: 'radio',
          checked: widgetMode === mode,
          click: () => setWidgetMode(mode),
        })),
      },
      {
        label: '悬浮窗鼠标穿透',
        type: 'checkbox',
        checked: Boolean(clickThrough),
        click: (item) => setClickThrough(item.checked),
      },
      { type: 'separator' },
      {
        label: '开机自动启动',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => {
          app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--widget-only'] });
        },
      },
      { label: `服务地址 ${BASE}`, enabled: false },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          app.isQuiting = true;
          app.quit();
        },
      },
    ]),
  );
}

function setClickThrough(enabled) {
  if (!widgetWindow) return;
  widgetClickThrough = Boolean(enabled);
  widgetWindow.__clickThrough = widgetClickThrough;
  widgetWindow.setIgnoreMouseEvents(widgetClickThrough, { forward: true });
  // 通知渲染端显示/隐藏"穿透中"提示，用户才知道为什么点不动
  if (!widgetWindow.isDestroyed()) {
    widgetWindow.webContents.send('board:widget-click-through', widgetClickThrough);
  }
  saveWidgetState();
  refreshTrayMenu();
}

/** 当前窗口应采用的尺寸。 */
function widgetSpec() {
  return WIDGET_MODES[widgetMode] || WIDGET_MODES.full;
}

/** 托盘切换悬浮窗尺寸；窗口未创建时只记录模式，下次创建时套用。 */
function setWidgetMode(mode) {
  if (!WIDGET_MODES[mode]) return;
  widgetMode = mode;
  applyWidgetBounds();
  refreshTrayMenu();
}

/** 套用窗口尺寸、通知渲染端并保持当前中心位置。 */
function applyWidgetBounds() {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  const spec = widgetSpec();
  const bounds = widgetWindow.getBounds();
  // 以当前中心为基准缩放：用户拖到哪儿，换尺寸后就还在那儿。
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const pos = clampToWorkArea(
    Math.round(centerX - spec.width / 2),
    Math.round(centerY - spec.height / 2),
    spec.width,
    spec.height,
  );
  widgetWindow.setBounds({ x: pos.x, y: pos.y, width: spec.width, height: spec.height }, false);
  widgetWindow.setAlwaysOnTop(true, 'screen-saver');
  widgetWindow.webContents.send('board:widget-mode', widgetMode);
  if (widgetPos) {
    widgetPos = { x: pos.x, y: pos.y };
    scheduleSaveWidgetState();
  }
}

/* ------------------------------ 数据推送 ------------------------------ */

let lastPayload = { snapshot: null, usage: null, system: null };
let lastUsageAt = 0;
let lastSystemAt = 0;
/** 用量与系统状态的拉取间隔：服务端本身有 TTL，这里再拉长一档。 */
const USAGE_INTERVAL = 5000;
const SYSTEM_INTERVAL = 1500;

/** 是否还有可见窗口（主窗口在前台，或悬浮窗没被隐藏）。 */
function anyWindowVisible() {
  const mainVisible = Boolean(mainWindowShown && mainWindow && !mainWindow.isDestroyed());
  const widgetVisible = Boolean(
    widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible(),
  );
  return mainVisible || widgetVisible;
}

let mainDragTimer = null;
/** 主窗口是否正在被拖动（松手后 250ms 内仍算，避免停顿间隙漏判）。 */
let mainDragging = false;

/**
 * 标记"主窗口正在拖动"。
 *
 * 拖动时浏览器每帧都要重绘整屏；此时再推数据触发全量 DOM 重建，
 * 就会明显掉帧、不跟手。所以拖动期间停掉推送与前端定时器，
 * 松手后立刻补一次。
 */
function markMainDragging() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainDragging) {
    mainDragging = true;
    mainWindow.webContents.send('board:dragging', true);
  }
  if (mainDragTimer) clearTimeout(mainDragTimer);
  mainDragTimer = setTimeout(() => {
    mainDragTimer = null;
    mainDragging = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('board:dragging', false);
    }
    pollData(true);
  }, 250);
}

/**
 * 拉取并推送数据。
 *
 * 全部窗口隐藏（托盘静默）时直接跳过，避免每 1.5 秒空转三份请求。
 * `force` 用于窗口刚显示时立即补一次。
 */
async function pollData(force = false) {
  if (!force && (mainDragging || !anyWindowVisible())) return;
  const now = Date.now();
  const wantUsage = force || now - lastUsageAt >= USAGE_INTERVAL;
  const wantSystem = force || now - lastSystemAt >= SYSTEM_INTERVAL;
  try {
    const [snapshot, usage, system] = await Promise.all([
      fetchJson(`${BASE}/api/state`, 15000),
      wantUsage ? fetchJson(`${BASE}/api/usage`, 20000).catch(() => null) : null,
      wantSystem ? fetchJson(`${BASE}/api/system`, 8000).catch(() => null) : null,
    ]);
    if (wantUsage) lastUsageAt = now;
    if (wantSystem) lastSystemAt = now;
    lastPayload = {
      snapshot,
      usage: usage ?? lastPayload.usage,
      system: system ?? lastPayload.system,
    };
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      widgetWindow.webContents.send('board:data', lastPayload);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('board:data', lastPayload);
    }
  } catch (error) {
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      widgetWindow.webContents.send('board:error', { message: error.message });
    }
  }
}

/* --------------------------------- IPC --------------------------------- */

ipcMain.handle('board:get', () => lastPayload);
// preload 在渲染进程执行，用同步通道取资源路径（渲染进程拿不到 app.isPackaged）。
ipcMain.on('board:asset-base', (event) => {
  event.returnValue = LOGO_BASE;
});
ipcMain.handle('board:get-widget-state', () => ({
  mode: widgetMode,
}));
ipcMain.on('board:open-main', (_event, payload) => {
  const hash = typeof payload?.hash === 'string' ? payload.hash : '';
  // 窗口还没建：直接把 hash 拼进 loadURL，否则 executeJavaScript 会在页面加载前执行而失效
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(hash);
    showMainWindow();
    return;
  }
  showMainWindow();
  if (hash) {
    mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)}`);
  }
});
ipcMain.on('board:toggle-widget', () => toggleWidget());
ipcMain.on('board:resize-widget', (_event, size) => {
  if (!widgetWindow || !size?.width) return;
  if (WIDGET_MODES[size.mode]) widgetMode = size.mode;
  // 与托盘菜单走同一条路径，避免两套尺寸逻辑各自漂移
  applyWidgetBounds();
  refreshTrayMenu();
});
ipcMain.on('board:set-widget-mode', (_event, mode) => setWidgetMode(mode));

/* ------------------------------ 拖动 ------------------------------ */

/**
 * 拖动状态。
 *
 * 位置不靠增量累加，而是记下「起始光标 + 起始窗口位置」，
 * 每次移动都用当前光标绝对坐标重算 —— 中间丢几帧也不会偏移。
 * getCursorScreenPoint 与 getPosition 同为 DIP 单位，可直接相加。
 */
let widgetDrag = null;

ipcMain.on('board:drag-widget-start', () => {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  const { screen } = require('electron');
  widgetDrag = {
    cursor: screen.getCursorScreenPoint(),
    origin: widgetWindow.getPosition(),
  };
});

ipcMain.on('board:drag-widget-move', (_event, payload) => {
  if (!widgetDrag || !widgetWindow || widgetWindow.isDestroyed()) return;
  const dx = Number(payload?.dx) || 0;
  const dy = Number(payload?.dy) || 0;
  const { screen } = require('electron');
  const cursor = screen.getCursorScreenPoint();
  /*
   * 优先用光标增量：getCursorScreenPoint 与 getPosition 同为 DIP，可直接相加。
   * 渲染进程上报的 screenX 是 CSS 像素，Windows 缩放非 100% 时与 DIP 不同量纲，
   * 两者混用会选错导致偏移，所以只把它当作"光标没动"时的回退（合成事件走这条）。
   */
  const cursorDx = cursor.x - widgetDrag.cursor.x;
  const cursorDy = cursor.y - widgetDrag.cursor.y;
  const useX = cursorDx !== 0 ? cursorDx : dx;
  const useY = cursorDy !== 0 ? cursorDy : dy;
  widgetWindow.setPosition(
    Math.round(widgetDrag.origin[0] + useX),
    Math.round(widgetDrag.origin[1] + useY),
  );
});

ipcMain.on('board:drag-widget-end', () => {
  widgetDrag = null;
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    const bounds = widgetWindow.getBounds();
    widgetPos = { x: bounds.x, y: bounds.y };
    scheduleSaveWidgetState();
  }
});
ipcMain.on('board:click-through', (_event, enabled) => setClickThrough(Boolean(enabled)));
ipcMain.on('board:quit', () => {
  app.isQuiting = true;
  app.quit();
});
ipcMain.on('board:jump', (_event, sessionId) => {
  const body = JSON.stringify({ sessionId });
  const req = http.request(
    {
      hostname: HOST,
      port: PORT,
      path: '/api/jump',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    },
    (res) => res.resume(),
  );
  req.on('error', () => {});
  req.write(body);
  req.end();
});

/* --------------------------------- 启动 --------------------------------- */

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  /*
   * 服务不等 Electron 就绪就开始启动。
   *
   * 原来把 ensureServer() 放在 whenReady 之后，Electron 自身的初始化
   * （约 300ms）与服务冷启动（约 360ms）是串行的；现在并行，
   * 等到 whenReady 时服务多半已经就绪。
   */
  const serverReady = ensureServer().catch((error) => {
    console.error('[desktop] 服务启动失败', error?.message || error);
  });

  app.whenReady().then(async () => {
    // 先恢复上次的悬浮窗位置与状态，再建窗口
    loadWidgetState();

    /*
     * 命令行 / 环境变量覆盖持久化状态。
     *
     * 必须放在 loadWidgetState() 之后：之前写在模块顶层，
     * 会被这里恢复出来的持久化状态整个覆盖掉，--widget-mode 一直形同虚设。
     */
    {
      const modeArg = process.argv.find((arg) => arg.startsWith('--widget-mode='));
      const wanted = modeArg ? modeArg.split('=')[1] : '';
      if (WIDGET_MODES[wanted]) widgetMode = wanted;
      const forceMode = process.env.BOARD_WIDGET_FORCE;
      if (forceMode && WIDGET_MODES[forceMode]) widgetMode = forceMode;
      // 宣传片截图要正常态：穿透态会把主体降噪到 40% 并叠一条锁定条
      if (process.env.BOARD_WIDGET_CLICK_THROUGH === '0') widgetClickThrough = false;
      if (process.env.BOARD_WIDGET_CLICK_THROUGH === '1') widgetClickThrough = true;
    }

    await serverReady;

    createTray();
    if (!WIDGET_ONLY) createMainWindow();
    createWidgetWindow();

    pollData(true);
    setInterval(pollData, 1500);

    globalShortcut.register('CommandOrControl+Shift+A', () => toggleWidget());

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });

    // 开发自检：--widget-main-test 验证「主窗口打开时悬浮窗隐藏，关闭后恢复」。
    if (process.argv.includes('--widget-main-test')) {
      const report = [];
      try {
        // 等主窗口真正显示再断言，否则测到的不是目标状态
        for (let i = 0; i < 40 && !mainWindowShown; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        report.push({
          step: 'main-open',
          mainVisible: mainWindowShown,
          widgetVisible: Boolean(widgetWindow && widgetWindow.isVisible()),
          mainBounds: mainWindow ? mainWindow.getBounds() : null,
        });
        // 停留几秒，方便外部脚本在"主窗口开着"的状态下抓屏核对
        await new Promise((resolve) => setTimeout(resolve, 7000));
        if (mainWindow) mainWindow.close();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        report.push({
          step: 'main-closed',
          widgetVisible: Boolean(widgetWindow && widgetWindow.isVisible()),
        });
      } catch (error) {
        report.push({ step: 'error', message: error.message });
      }
      console.log(`WIDGET_MAIN_TEST ${JSON.stringify(report)}`);
      // 保持运行一段时间，便于外部脚本抓全屏核对悬浮窗显隐
      await new Promise((resolve) => setTimeout(resolve, 9000));
      app.isQuiting = true;
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    // 托盘常驻，不随窗口关闭退出
    if (process.platform !== 'darwin') return;
  });

  app.on('before-quit', () => {
    globalShortcut.unregisterAll();
    if (serverProcess && !serverProcess.killed) {
      serverProcess.kill();
    }
  });
}
