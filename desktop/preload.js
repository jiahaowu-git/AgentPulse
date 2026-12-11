/**
 * 预加载脚本：向渲染进程暴露最小化的桥接 API。
 */
const { contextBridge, ipcRenderer } = require('electron');

/**
 * 品牌 logo 的绝对 base URL，由主进程计算后同步传入。
 *
 * 开发态：<项目根>/public/logos/
 * 打包态：resources/public/logos/（public/ 被复制到 resources 下）
 *
 * 用 file URL 而不是相对路径，是因为打包后相对路径 ../public/logos 会指向
 * asar 内部不存在的位置。
 */
const LOGO_BASE = ipcRenderer.sendSync('board:asset-base');

contextBridge.exposeInMainWorld('board', {
  logoBase: LOGO_BASE,
  get: () => ipcRenderer.invoke('board:get'),
  getWidgetState: () => ipcRenderer.invoke('board:get-widget-state'),
  onData: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('board:data', listener);
    return () => ipcRenderer.removeListener('board:data', listener);
  },
  onError: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('board:error', listener);
    return () => ipcRenderer.removeListener('board:error', listener);
  },
  openMain: (hash) => ipcRenderer.send('board:open-main', hash ? { hash } : null),
  toggleWidget: () => ipcRenderer.send('board:toggle-widget'),
  setClickThrough: (enabled) => ipcRenderer.send('board:click-through', enabled),
  resizeWidget: (width, height, mode) =>
    ipcRenderer.send('board:resize-widget', { width, height, mode }),
  onWidgetMode: (handler) => {
    const listener = (_event, mode) => handler(mode);
    ipcRenderer.on('board:widget-mode', listener);
    return () => ipcRenderer.removeListener('board:widget-mode', listener);
  },
  onWidgetClickThrough: (handler) => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('board:widget-click-through', listener);
    return () => ipcRenderer.removeListener('board:widget-click-through', listener);
  },
  onDragging: (handler) => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('board:dragging', listener);
    return () => ipcRenderer.removeListener('board:dragging', listener);
  },
  quit: () => ipcRenderer.send('board:quit'),
  jump: (sessionId) => ipcRenderer.send('board:jump', sessionId),
  // 拖动：渲染进程只负责采集指针位移，位置由主进程按光标绝对坐标计算。
  startWidgetDrag: () => ipcRenderer.send('board:drag-widget-start'),
  moveWidgetDrag: (dx, dy) => ipcRenderer.send('board:drag-widget-move', { dx, dy }),
  endWidgetDrag: () => ipcRenderer.send('board:drag-widget-end'),
});
