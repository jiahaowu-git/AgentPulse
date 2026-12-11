/**
 * AI 工具注册表。
 *
 * 每个条目描述一个 AI 编程 / 助理工具，以及：
 *   - 进程特征：用于判定"此刻是否正在运行"
 *   - 会话采集器：用于列出该工具的会话与正在做的事
 *
 * 新增工具只需在此追加一项（若有专属会话存储，再补一个 collector）。
 */

/** @typedef {'cli'|'ide'|'app'} ToolKind */

/**
 * 进程特征写法约定：
 *   - cmdlinePatterns 必须锚定到路径分隔符或可执行文件后缀，
 *     不要用裸关键词——否则工作目录名里出现 "trae"/"codebuddy" 就会误判。
 *   - processNames 做全名精确比较（不分大小写）。
 */
export const TOOLS = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    short: 'Claude',
    kind: 'cli',
    accent: '#d97757',
    processNames: ['claude.exe', 'claude.cmd'],
    cmdlinePatterns: [
      /@anthropic-ai[\\/]claude-code/i,
      /[\\/]claude-code[\\/]cli\.js/i,
      /[\\/]claude(\.exe|\.cmd)?"?\s+--/i,
    ],
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    short: 'Codex',
    kind: 'cli',
    accent: '#10a37f',
    processNames: ['codex.exe'],
    cmdlinePatterns: [/@openai[\\/]codex/i, /[\\/]codex(\.exe|\.cmd)?"?\s/i],
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    short: 'CodeBuddy',
    kind: 'cli',
    accent: '#2f7cf6',
    processNames: ['codebuddy.exe', 'codebuddy cn.exe'],
    cmdlinePatterns: [
      /@tencent-ai[\\/]agent-harness/i,
      /[\\/]codebuddy[\\/]/i,
      /[\\/]codebuddy( cn)?\.exe/i,
      /genie[\\/]harness/i,
    ],
  },
  {
    id: 'minimax-code',
    label: 'MiniMax Code',
    short: 'MiniMax',
    kind: 'ide',
    accent: '#5b8cff',
    processNames: ['minimax code.exe'],
    cmdlinePatterns: [/[\\/]minimax code\.exe/i, /@mavis[\\/]local-runtime/i],
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    short: 'Gemini',
    kind: 'cli',
    accent: '#4285f4',
    processNames: ['gemini.exe', 'gemini.cmd'],
    cmdlinePatterns: [/@google[\\/]gemini-cli/i, /[\\/]gemini(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    /*
     * Google Antigravity：独立的 AI IDE。
     *
     * 它把状态写在 `~/.gemini/antigravity/` 下，但**不是** Gemini CLI——
     * 两者只是共用 `.gemini` 目录。进程名 Antigravity.exe。
     */
    id: 'antigravity',
    label: 'Antigravity',
    short: 'Antigravity',
    kind: 'ide',
    accent: '#4285f4',
    processNames: ['antigravity.exe'],
    cmdlinePatterns: [
      /[\\/]antigravity[\\/]Antigravity\.exe/i,
      /[\\/]antigravity[\\/]resources[\\/]/i,
      /override_ide_name antigravity/i,
    ],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    short: 'Cursor',
    kind: 'ide',
    accent: '#a1a1aa',
    processNames: ['cursor.exe'],
    cmdlinePatterns: [/[\\/]cursor\.exe/i, /[\\/]cursor-agent(\.exe|\.js)?/i],
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    short: 'Windsurf',
    kind: 'ide',
    accent: '#5eead4',
    processNames: ['windsurf.exe'],
    cmdlinePatterns: [/[\\/]windsurf\.exe/i, /[\\/]windsurf[\\/]/i],
  },
  {
    id: 'trae',
    label: 'Trae',
    short: 'Trae',
    kind: 'ide',
    accent: '#3ecf8e',
    processNames: ['trae.exe'],
    cmdlinePatterns: [/[\\/]trae( cn| solo)?\.exe/i, /[\\/]trae[\\/](resources|bin)[\\/]/i],
  },
  {
    id: 'zed',
    label: 'Zed',
    short: 'Zed',
    kind: 'ide',
    accent: '#e5e5e5',
    processNames: ['zed.exe'],
    cmdlinePatterns: [/[\\/]zed\.exe/i],
  },
  {
    id: 'doubao',
    label: '豆包',
    short: '豆包',
    kind: 'app',
    accent: '#3d7fff',
    processNames: ['doubao.exe'],
    cmdlinePatterns: [/[\\/]doubao\.exe/i, /[\\/]豆包[\\/]/i],
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    short: 'OpenCode',
    kind: 'cli',
    accent: '#b57bee',
    processNames: ['opencode.exe'],
    cmdlinePatterns: [/[\\/]opencode[\\/]/i, /[\\/]opencode(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'cline',
    label: 'Cline',
    short: 'Cline',
    kind: 'cli',
    accent: '#22d3ee',
    processNames: ['cline.exe'],
    cmdlinePatterns: [/[\\/]cline[\\/]/i, /[\\/]cline(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    short: 'Copilot',
    kind: 'cli',
    accent: '#8b95a5',
    processNames: ['copilot.exe', 'github-copilot.exe'],
    cmdlinePatterns: [/[\\/]copilot[\\/]npm-loader\.js/i, /@github[\\/]copilot/i],
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    short: 'Droid',
    kind: 'cli',
    accent: '#f472b6',
    processNames: ['droid.exe'],
    cmdlinePatterns: [/[\\/]droid(\.exe)?\s/i, /@factory-ai[\\/]/i],
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    short: 'OpenClaw',
    kind: 'cli',
    accent: '#f59e0b',
    processNames: ['openclaw.exe'],
    cmdlinePatterns: [/[\\/]openclaw[\\/]/i, /[\\/]openclaw(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'aider',
    label: 'Aider',
    short: 'Aider',
    kind: 'cli',
    accent: '#4ecdc4',
    processNames: ['aider.exe'],
    cmdlinePatterns: [/[\\/]aider(\.exe)?\s/i, /[\\/]aider[\\/]main\.py/i],
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    short: 'Qwen',
    kind: 'cli',
    accent: '#8f6ff0',
    processNames: ['qwen.exe', 'qwen.cmd'],
    cmdlinePatterns: [/@qwen-code[\\/]qwen-code/i, /[\\/]qwen(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    short: 'Kimi',
    kind: 'cli',
    accent: '#6366f1',
    processNames: ['kimi.exe'],
    cmdlinePatterns: [/[\\/]kimi-cli[\\/]/i, /[\\/]kimi(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'glm',
    label: 'GLM CLI',
    short: 'GLM',
    kind: 'cli',
    accent: '#38bdf8',
    processNames: ['glm.exe'],
    cmdlinePatterns: [/[\\/]glm-cli[\\/]/i, /[\\/]glm(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek CLI',
    short: 'DeepSeek',
    kind: 'cli',
    accent: '#4d6bfe',
    processNames: ['deepseek.exe'],
    cmdlinePatterns: [/[\\/]deepseek-cli[\\/]/i, /[\\/]deepseek(\.exe|\.cmd)?\s/i],
  },
  {
    id: 'goose',
    label: 'Goose',
    short: 'Goose',
    kind: 'cli',
    accent: '#f0916a',
    processNames: ['goose.exe'],
    cmdlinePatterns: [/[\\/]goose(\.exe)?\s/i],
  },

  /* ---------------- 腾讯系：CodeBuddy 面向编码，WorkBuddy 面向办公 ---------------- */
  {
    /*
     * WorkBuddy：腾讯的 AI 办公协同桌面工作台（不是编程工具）。
     * 与 CodeBuddy 同属 WorkBuddy Enterprise 品牌，但产品定位不同。
     */
    id: 'workbuddy',
    label: 'WorkBuddy',
    short: 'WorkBuddy',
    kind: 'app',
    accent: '#0ea5e9',
    processNames: ['workbuddy.exe'],
    cmdlinePatterns: [/[\\/]workbuddy[\\/]WorkBuddy\.exe/i, /[\\/]workbuddy[\\/]resources[\\/]/i],
  },

  /* ---------------- xAI ---------------- */
  {
    id: 'grok',
    label: 'Grok CLI',
    short: 'Grok',
    kind: 'cli',
    accent: '#64748b',
    processNames: ['grok.exe', 'grok.cmd'],
    cmdlinePatterns: [/@vibe-kit[\\/]grok-cli/i, /[\\/]grok(\.exe|\.cmd|\.js)?"?\s/i],
  },

  /* ---------------- 主流 CLI agent（包名与配置目录已核对） ---------------- */
  {
    id: 'amp',
    label: 'Amp',
    short: 'Amp',
    kind: 'cli',
    accent: '#f59e0b',
    processNames: ['amp.exe', 'amp.cmd'],
    cmdlinePatterns: [/@sourcegraph[\\/]amp/i, /@ampcode[\\/]cli/i, /[\\/]amp(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'crush',
    label: 'Crush',
    short: 'Crush',
    kind: 'cli',
    accent: '#ec4899',
    processNames: ['crush.exe'],
    cmdlinePatterns: [/@charmland[\\/]crush/i, /[\\/]crush(\.exe|\.js)?"?\s/i],
  },
  {
    id: 'kilo',
    label: 'Kilo Code',
    short: 'Kilo',
    kind: 'cli',
    accent: '#8b5cf6',
    processNames: ['kilo.exe', 'kilo.cmd'],
    cmdlinePatterns: [/kilo-code/i, /[\\/]kilo(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'kiro',
    label: 'Kiro',
    short: 'Kiro',
    kind: 'ide',
    accent: '#f97316',
    processNames: ['kiro.exe', 'kiro.cmd'],
    cmdlinePatterns: [/@aws[\\/]kiro/i, /[\\/]kiro(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'roo',
    label: 'Roo Code',
    short: 'Roo',
    kind: 'cli',
    accent: '#ef4444',
    processNames: ['roo.exe', 'roo.cmd'],
    cmdlinePatterns: [/roo-code/i, /[\\/]roo(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'continue',
    label: 'Continue',
    short: 'Continue',
    kind: 'cli',
    accent: '#06b6d4',
    processNames: ['continue.exe', 'cn.exe'],
    cmdlinePatterns: [/@continuedev[\\/]/i, /continue-cli/i, /[\\/]continue(\.exe|\.js)?"?\s/i],
  },
  {
    id: 'cody',
    label: 'Cody',
    short: 'Cody',
    kind: 'cli',
    accent: '#22c55e',
    processNames: ['cody.exe', 'cody.cmd'],
    cmdlinePatterns: [/@sourcegraph[\\/]cody/i, /[\\/]cody(\.exe|\.cmd|\.js)?"?\s/i],
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    short: 'iFlow',
    kind: 'cli',
    accent: '#3b82f6',
    processNames: ['iflow.exe', 'iflow.cmd'],
    cmdlinePatterns: [/@iflow-ai[\\/]iflow-cli/i, /[\\/]iflow(\.exe|\.cmd|\.js)?"?\s/i],
  },
];

/**
 * 未能归类但明显是 AI 助手的进程特征。
 *
 * 只放"没有专属注册项"的通用关键词；已明确注册的工具（cline / roo /
 * continue / copilot 等）不要在这里重复，否则会先落进"其他 AI 工具"。
 */
export const GENERIC_AI_PATTERNS = [
  /\bagent[-_ ]?harness\b/i,
  /\bllm[-_ ]?agent\b/i,
  /\bchat[-_ ]?agent\b/i,
  /\bautogen\b/i,
  /\blangchain\b/i,
  /\bcrewai\b/i,
  /\bopenhands\b/i,
];

export const TOOL_BY_ID = new Map(TOOLS.map((tool) => [tool.id, tool]));

export function toolLabel(toolId) {
  return TOOL_BY_ID.get(toolId)?.label ?? toolId;
}

export function toolAccent(toolId) {
  return TOOL_BY_ID.get(toolId)?.accent ?? '#64748b';
}

/**
 * 判断一个进程属于哪个工具。
 * @param {{name: string, cmdline: string}} proc
 * @returns {string|null} tool id，未匹配返回 null
 */
export function matchTool(proc) {
  const name = (proc.name || '').toLowerCase();
  const cmdline = proc.cmdline || '';

  // 先用命令行精确匹配（node 承载的 CLI 工具），再用进程名匹配。
  for (const tool of TOOLS) {
    if (tool.cmdlinePatterns?.some((pattern) => pattern.test(cmdline))) return tool.id;
  }
  for (const tool of TOOLS) {
    if (tool.processNames?.some((candidate) => candidate.toLowerCase() === name)) return tool.id;
  }
  if (GENERIC_AI_PATTERNS.some((pattern) => pattern.test(cmdline) || pattern.test(name))) {
    return 'other-ai';
  }
  return null;
}

export const OTHER_AI_TOOL = {
  id: 'other-ai',
  label: '其他 AI 工具',
  short: '其他',
  kind: 'cli',
  accent: '#8b93a7',
};

/**
 * 已知状态目录（相对用户目录）。
 * 用于判断"该工具是否安装在本机"，即使当前没有活动也展示出来。
 */
export const TOOL_STATE_DIRS = {
  'claude-code': ['.claude/projects'],
  codex: ['.codex'],
  codebuddy: ['.codebuddy/projects'],
  'minimax-code': ['.minimax/v2'],
  gemini: ['.gemini/tmp', '.gemini/history'],
  antigravity: ['.gemini/antigravity', 'AppData/Roaming/Antigravity'],
  cursor: ['.cursor'],
  windsurf: ['.codeium/windsurf', '.windsurf'],
  trae: ['.trae-cn', '.trae'],
  zed: ['.config/zed', 'AppData/Roaming/Zed'],
  doubao: ['AppData/Local/Doubao', 'AppData/Roaming/Doubao'],
  opencode: ['.opencode', '.local/share/opencode'],
  cline: ['.cline'],
  copilot: ['.copilot'],
  droid: ['.factory', '.config/droid'],
  openclaw: ['.openclaw'],
  aider: ['.aider.conf.yml'],
  qwen: ['.qwen'],
  kimi: ['.kimi'],
  glm: ['.glm'],
  deepseek: ['.deepseek'],
  goose: ['.goose', '.config/goose'],
  workbuddy: ['.workbuddy', 'AppData/Roaming/WorkBuddy'],
  grok: ['.grok'],
  amp: ['.amp', '.config/amp'],
  crush: ['.crush', '.config/crush'],
  kilo: ['.kilocode', '.config/kilo'],
  kiro: ['.kiro', '.config/kiro'],
  roo: ['.roo'],
  continue: ['.continue'],
  cody: ['.cody'],
  iflow: ['.iflow'],
};

