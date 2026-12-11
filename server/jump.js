/**
 * 桌面端跳转。
 *
 * MiniMax Code 注册了自定义协议 `minimax-cn://`（国内版），
 * 协议解析器接受任意 action + 查询参数：
 *   minimax-cn://open                    → 唤起并聚焦应用
 *   minimax-cn://open?sessionId=<id>     → 聚焦应用并携带会话标识
 *
 * 注意：当前桌面端的深链处理器只绑定了"聚焦窗口"（`navigate` action 走的是
 * 订阅支付流程），并未实现"按会话 ID 直达会话视图"。因此这里保证的是
 * **唤起并聚焦桌面端**，会话 ID 会同时复制到剪贴板，供用户在内置搜索框中定位。
 */
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const PROTOCOL = 'minimax-cn';

/** 已知的备用协议（海外版 / 测试环境）。 */
const FALLBACK_PROTOCOLS = ['minimax-cn', 'minimax'];

export function buildDeepLink(sessionId, protocol = PROTOCOL) {
  const url = new URL(`${protocol}://open`);
  if (sessionId) url.searchParams.set('sessionId', sessionId);
  return url.toString();
}

/**
 * 检查协议是否已在系统中注册（仅 Windows 可判断）。
 * 返回 true / false / null（无法判断）。
 */
export async function isProtocolRegistered(protocol = PROTOCOL) {
  if (process.platform !== 'win32') return null;
  try {
    await execFileAsync('reg.exe', ['query', `HKCU\\Software\\Classes\\${protocol}`, '/ve'], {
      windowsHide: true,
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

async function spawnDetached(command, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => resolve(false));
      child.unref();
      // 无法确认子进程是否成功拉起协议处理器，只能按"已派发"处理。
      setTimeout(() => resolve(true), 150);
    } catch {
      resolve(false);
    }
  });
}

/**
 * 唤起并聚焦 MiniMax Code 桌面端。
 * @returns {Promise<{ok: boolean, url: string, method: string, registered: boolean|null, error?: string}>}
 */
export async function focusDesktopApp(sessionId) {
  const url = buildDeepLink(sessionId);
  const registered = await isProtocolRegistered(PROTOCOL);

  // macOS / Linux：交给系统默认协议处理器（open / xdg-open）
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const dispatched = await spawnDetached(command, [url]);
    return dispatched
      ? { ok: true, url, method: command, registered }
      : {
          ok: false,
          url,
          method: command,
          registered,
          error: `唤起失败（${command} 不可用），请手动打开 MiniMax Code`,
        };
  }

  // 首选 rundll32 走系统默认协议处理器，回落 explorer。
  const candidates = [
    { method: 'rundll32', command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] },
    { method: 'explorer', command: 'explorer.exe', args: [url] },
  ];

  for (const candidate of candidates) {
    const dispatched = await spawnDetached(candidate.command, candidate.args);
    if (dispatched) {
      return { ok: true, url, method: candidate.method, registered };
    }
  }

  return {
    ok: false,
    url,
    method: 'none',
    registered,
    error: '唤起桌面端失败，请确认 MiniMax Code 正在运行',
  };
}

/**
 * 在系统文件管理器中打开工作区目录。
 */
export async function openWorkspace(dir) {
  if (!dir) {
    return { ok: false, error: '未提供目录' };
  }
  const target = path.resolve(dir);
  if (!existsSync(target)) {
    return { ok: false, error: `目录不存在：${target}` };
  }

  const command =
    process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const dispatched = await spawnDetached(command, [target]);
  return dispatched
    ? { ok: true, path: target }
    : { ok: false, error: `打开目录失败（${command} 不可用）` };
}
