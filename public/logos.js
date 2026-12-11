/**
 * AI 工具 Logo 注册表。
 *
 * 优先使用本机收集到的真实品牌图标（public/logos/*.png），
 * 缺失时回退到按品牌色生成的首字母标识，保证界面上永远"有脸可认"。
 */

/** 已收录真实图标的工具 → public/logos 下的文件名。 */
export const LOGO_FILES = {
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

/**
 * 部分源图自带大量透明留白，放进图标块里会显得偏小，这里做一次放大裁切。
 * 值为缩放倍率。
 */
const LOGO_SCALE = {
  doubao: 1.75,
};

/**
 * 没有真实图标的工具，用品牌色的首字母兜底。
 *
 * 收录了主流平台但暂时没有图标文件的那些；等补上 PNG 后
 * 把对应条目加进 LOGO_FILES 即可，这里不用动。
 */
const FALLBACKS = {
  aider: { color: '#4ecdc4', text: 'A' },
  goose: { color: '#f0916a', text: 'G' },
  'other-ai': { color: '#8b93a7', text: 'AI' },
  qwen: { color: '#8f6ff0', text: 'Q' },
  workbuddy: { color: '#0ea5e9', text: 'W' },
  amp: { color: '#f59e0b', text: 'Am' },
  crush: { color: '#ec4899', text: 'Cr' },
  kilo: { color: '#8b5cf6', text: 'K' },
  kiro: { color: '#f97316', text: 'Ki' },
  roo: { color: '#ef4444', text: 'R' },
  continue: { color: '#06b6d4', text: 'C' },
  cody: { color: '#22c55e', text: 'Co' },
  iflow: { color: '#3b82f6', text: 'iF' },
};

/** 工具 → Logo 渲染所需的全部信息。 */
export function logoFor(toolId, label = '', accent = '#64748b') {
  const file = LOGO_FILES[toolId];
  if (file) {
    return {
      kind: 'image',
      src: `./logos/${file}`,
      scale: LOGO_SCALE[toolId] || 1,
      accent,
    };
  }
  const fallback = FALLBACKS[toolId];
  const text = fallback?.text || (label || toolId || '?').trim().slice(0, 1).toUpperCase();
  return {
    kind: 'text',
    text,
    accent: fallback?.color || accent,
  };
}

/**
 * 生成一个 Logo 的 HTML 片段。
 * @param {string} toolId
 * @param {{label?:string, accent?:string, size?:number, className?:string}} opts
 */
export function logoHtml(toolId, opts = {}) {
  const { label = '', accent = '#64748b', size = 20, className = '' } = opts;
  const logo = logoFor(toolId, label, accent);
  const style = `width:${size}px;height:${size}px`;
  if (logo.kind === 'image') {
    const inner = `<img src="${logo.src}" alt="" loading="lazy" draggable="false"${
      logo.scale !== 1 ? ` style="transform:scale(${logo.scale})"` : ''
    }>`;
    return `<span class="tool-logo ${className}" style="${style};--logo-accent:${accent}">${inner}</span>`;
  }
  return `<span class="tool-logo tool-logo-text ${className}" style="${style};--logo-accent:${logo.accent}">${escapeText(
    logo.text,
  )}</span>`;
}

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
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
