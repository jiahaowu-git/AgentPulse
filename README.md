# AgentPulse

本机所有 AI 编程 / 助理工具的**实时运行状态看板**：谁在跑、在干什么、跑了多久、有哪些会话、花了多少 token。

![覆盖范围](https://img.shields.io/badge/覆盖-MiniMax%20Code%20%7C%20Claude%20Code%20%7C%20CodeBuddy%20%7C%20Codex%20%7C%20Antigravity%20%7C%20豆包%20%7C%20Cursor%20%7C%20Trae-informational)
![License](https://img.shields.io/badge/license-MIT-blue)
![Node](https://img.shields.io/badge/node-%E2%89%A522.5-5FA04E)

零外部依赖，只用 Node.js 内置模块（`node:sqlite` + `node:http`）。桌面壳用 Electron。

> 收录 32 个主流 AI 平台，进程层 + 会话层双层采集，全部数据源**只读**。

---

## 快速开始

### 网页版

```bash
cd AgentPulse        # 克隆后的项目目录
npm start
# ➜ http://127.0.0.1:5178
```

需要 **Node.js ≥ 22.5**（`node:sqlite`）。本机 Node 24 已验证。

### 桌面版（推荐）

```bash
npm run desktop:install   # 首次：装 Electron（国内走 npmmirror 镜像）
npm run desktop           # 启动主窗口 + 置顶悬浮窗 + 系统托盘
```

| 命令 | 说明 |
| --- | --- |
| `npm start` | 只起服务端，用浏览器打开 |
| `npm run desktop` | Electron 桌面端（自动复用已在跑的服务） |
| `npm run desktop:widget` | 只起置顶悬浮窗 |
| `npm run desktop:install` | 安装桌面端依赖（Electron 38.x + electron-builder） |
| `npm run icon` | 重新生成 `desktop/icon.png` 与 `desktop/icon.ico` |
| `npm run pack` | 打包免安装目录（`desktop/dist/win-unpacked`） |
| `npm run dist` | 打包安装包 + 便携版（`desktop/dist/*.exe`） |

### 服务端参数

```bash
node server/server.js --port 6000 --host 0.0.0.0 --poll 800
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--port` / `-p` | `5178` | 监听端口 |
| `--host` / `-h` | `127.0.0.1` | 监听地址；改成 `0.0.0.0` 可供局域网访问 |
| `--poll` | `1200` | 状态刷新间隔（毫秒） |
| `--data-dir` / `-d` | `~/.minimax` | MiniMax Code 运行时数据目录 |

---

## 它能看到什么

看板分两层采集，**两层互补**：

### 第一层：进程扫描（覆盖所有工具）

通过 Windows CIM 全量枚举进程（~390 个进程，约 300ms），按命令行与进程名特征识别 AI 工具。

这层不依赖任何工具的会话存储格式，所以**凡是本机在跑的 AI 工具都能被看到**，包括只提供 GUI 的（如豆包）。

### 第二层：会话采集（知道"在干什么"）

逐工具解析其会话库，还原标题、最后动作、工作区与消息流。

| 工具 | 数据源 | 能力 |
| --- | --- | --- |
| MiniMax Code | `~/.minimax/v2/sqlite/runtime-state.sqlite` | 会话状态、后台任务、完整消息流 |
| Claude Code | `~/.claude/projects` 下的 `*.jsonl` | 标题、最后动作、完整消息流 |
| CodeBuddy | `~/.codebuddy/codebuddy.db` + `projects` 下的 `*.jsonl` | 结构化标题与状态 + 消息流 |
| Codex CLI | `~/.codex/state_5.sqlite` (`threads`) | 线程标题、模型、工作目录 |
| Antigravity | `~/.gemini/antigravity/conversation_summaries.db` | 对话标题、步骤数、预览 |

未列出的工具（Cursor、Trae、豆包、OpenCode、Aider、Qwen、Goose 等）通过进程层监控，**已安装但当前无活动**的工具也会出现在工具条上。

### 状态判定

以"最近活动时间"为准，60 秒内 = **运行中**，10 分钟内 = 活跃，24 小时内 = 空闲，更久 = 历史。

工具维度（工具卡上的状态芯片）按同一套阈值计算，但**以会话活跃度为主、进程在线兜底**：有运行中的会话就是"运行中"；只有进程活着、没有会话，算"活跃"；已安装但什么都没发生过，算"未知"。

---

## 用量统计

顶栏切到 **用量** 视图（或直接访问 `#usage`），是一整套 token / 成本分析面板。

### 指标

| 指标 | 口径 |
| --- | --- |
| 累计 Token | 输入 + 输出 + 缓存读 + 缓存写（推理 token 单列，不计入总量） |
| 估算成本 | 按模型单价推算，**每个金额都带来源标签**（见下） |
| 缓存命中率 | `cacheRead / (input + cacheRead)` |
| 近 1 小时 / 近 24 小时 | 燃烧速率，同时给出 token/分 |
| 推理 Token | 思考型模型的 thinking tokens（CodeBuddy / Claude Code / MiniMax 均支持） |

### 图表

- **Token 构成**：环形图，缓存读 / 输入 / 输出 / 缓存写 / 推理 五段拆分
- **每日趋势**：按天柱状图，滚动 30 天
- **活动热力图**：GitHub 风格，最近 **26 周**，颜色深浅代表用量大小
- **分维度明细**：可切换 **AI Agent / 模型** 两个维度，逐项列出每个工具、每个模型的 token 构成、总量、占比、调用次数、成本、活跃天数、平均延迟
- **按工具 / 按模型 / 按会话分摊**：三个分摊榜，条形宽度即占比
- **响应延迟**：样本数、首字延迟均值/P90、整轮耗时均值/P90，外加**整轮耗时分布直方图**（`<1s / 1–3s / 3–8s / 8–20s / 20–60s / >60s`），一眼看出"时间花在哪儿"
- **上下文占用**：当前各会话的上下文窗口占用率，按占用从大到小排

### 分维度明细的口径

| 列 | 口径 |
| --- | --- |
| **Token 构成** | 输入 / 输出 / 缓存读 / 缓存写 四段堆叠，悬停看具体数值 |
| **占比** | 该项占**当前维度**合计的比例（切到模型维度时，分母是全部模型的总量） |
| **调用** | 该项的调用次数 |
| **成本** | 按模型单价推算；完全没有定价时显示"无价"，已算出金额的仍显示金额 |
| **活跃天** | 按**最多 400 天的用量归档**统计，日志被清理后历史天数依然算得准 |
| **平均延迟** | 只覆盖**最近若干次请求样本**，不是全量延迟；没有样本显示"—" |

模型维度下**同一模型跨 AI Agent 已合并计数**，并列出它被哪些 Agent 调用过（例如 `MiniMax-M3.1-Flash` 同时被 MiniMax Code 和 Claude Code 使用）。

### 数据源与覆盖率

| 工具 | Token 来源 | 延迟来源 | 上下文来源 |
| --- | --- | --- | --- |
| MiniMax Code | `local_runtime_token_usage`（精确 input/output/cache_read/cache_write） | `usage.request_duration_ms` / `thinking_duration_ms` | `context_usage.components` |
| Claude Code | `message.usage`（input/output/cache_read/cache_creation/thinking） | — | — |
| CodeBuddy | `providerData.rawUsage`（含 `model_calls[].duration_ms`、`time_to_first_token_ms`） | ✅ | `context-usage` 事件 |
| Codex CLI | `threads.tokens_used`（本机表为空，接口已就绪） | — | — |
| Gemini CLI / Antigravity | 本机无 token 字段（接口已留好，有则自动接入） | — | — |

采集性能：JSONL 按字节偏移增量解析、SQLite 按自增主键增量拉取。首次全量约 220ms，之后每轮约 **9ms**，不干扰任何 AI 工具。

### 成本的来源标签

金额**不猜价**。每个模型要么命中内置定价表（标 `calculated`），要么明确标 `unpriced`：

| 来源标签 | 含义 |
| --- | --- |
| `calculated` | 按模型单价推算出来的 |
| `unpriced` | 该模型没有单价，**不计入金额**（但 token 照常统计） |

`/api/usage` 顶层还会给出 `cost.pricedTokens` / `cost.unpricedTokens`，让你一眼看出有多少 token 是"有价可算"的。

### 覆盖自己的定价

内置定价表可能过时。放一个覆盖文件即可，**改完全部历史金额会跟着重算**（归档只存 token，金额在读取时实时推算）：

```bash
# Windows
notepad "$USERPROFILE\.minimax\ai-agent-board\pricing.json"
```

```json
{
  "MiniMax-M3.1-Flash": { "input": 0.15, "output": 0.60, "cacheRead": 0.015 }
}
```

键名走模型名模糊匹配（大小写不敏感，支持 `claude-sonnet` 这类前缀）。支持字段：`input` / `output` / `cacheRead` / `cacheWrite` / `reasoning`。

### 历史归档（重点）

**Claude Code 与 CodeBuddy 会在 30 天后清理会话日志**，日志一删，基于日志统计出来的历史就会跟着塌陷——趋势图断崖、热力图丢格子、累计成本凭空少一大截。

看板为此做了一层**按天归档**：

- 每天的聚合结果（总量 + 按工具 + 按模型）单独落盘到
  `~/.minimax/ai-agent-board/usage-archive.json`
- 总量 / 按工具 / 按模型 / 按天**全部由归档重算**，日志被删也不掉数据
- 合并策略是**逐字段取大**：活数据变大时以活数据为准，变小时保留归档里的历史值——既能承接被清理的旧数据，又不会因重复采集而翻倍
- 保留 400 天；用量视图热力图右上角有绿色徽标显示「已归档 N 天 · 自 YYYY/MM/DD 起」
- 归档文件损坏时**自动降级为空归档**，绝不把看板带崩

```
~/.minimax/ai-agent-board/
├── pricing.json          # 你自己的定价覆盖（可选）
└── usage-archive.json    # 按天归档（自动生成，删掉即清空历史）
```

---

## 桌面端

```bash
npm run desktop
```

### 三个窗口

| 窗口 | 说明 |
| --- | --- |
| **主窗口** | 1440×900，含实时视图与用量视图，可切标签 |
| **悬浮窗** | **置顶**，实时刷新；可开**鼠标穿透**（不挡点击）。两种尺寸可随时切换： |
| ├ **普通** 344×282 | 环形图 + 工具列表 + 底栏系统状态 |
| └ **迷你** 214×60 | 单行胶囊：运行中数 + token/分 + 在线工具 Logo 堆叠 + CPU/内存/网络 |
| **系统托盘** | 右键菜单：打开主窗口 / 显示-隐藏悬浮窗 / 悬浮窗尺寸 / 悬浮窗鼠标穿透 / 开机自动启动 / 服务地址 / 退出 |

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl + Shift + A` | 全局快捷键，一键显示/隐藏悬浮窗 |

### 行为

- 启动时若 `5178` 已有服务在跑，**直接复用**；没有则自动拉起
- **主窗口在前台时悬浮窗自动隐藏**（两块界面信息高度重叠，同屏显示属于重复）；主窗口最小化或关闭后自动恢复。若你此前手动隐藏过悬浮窗，则不再自动弹出
- 悬浮窗常驻置顶但可穿透，不会挡住你正在做的事
- 关闭窗口不退出应用，退出请用托盘菜单
- 悬浮窗标题栏 `◱` 在普通 / 迷你之间切换；迷你版右上角 `◱` 展开回普通
- 拖动由 JS 指针事件驱动（标题栏、正文区、迷你胶囊都能拖），不用 `-webkit-app-region: drag`——后者在透明窗口上会吞掉指针事件，导致"有时拖得动有时拖不动"。拖动时自动关掉背景模糊以保证跟手
- **位置与状态会记住**：拖到哪儿、普通/迷你、是否穿透、是否手动隐藏，全部写在 `%APPDATA%/agentpulse-desktop/widget-state.json`，重启后原样恢复
- 切换尺寸时**以当前中心为基准缩放**并夹回显示器工作区，不再跳回右下角
- 开启鼠标穿透后，悬浮窗右上角会显示"穿透中"小徽标，提示为什么点击没反应

---

## 打包发布

```bash
npm run desktop:install   # 首次：装 Electron + electron-builder
npm run dist              # 出安装包 + 便携版
npm run pack              # 只出免安装目录（最快，用于自检）
```

产物在 `desktop/dist/`：

| 产物 | 大小 | 说明 |
| --- | --- | --- |
| `AgentPulse-1.0.0-setup.exe` | ≈98 MB | **安装包**（NSIS）：可选安装目录、自动创建桌面与开始菜单快捷方式 |
| `AgentPulse-1.0.0-x64.exe` | ≈90 MB | **免安装版**（portable）：单文件，双击即用，数据写用户目录 |
| `win-unpacked/` | ≈330 MB | 免安装目录版，便于直接替换文件排查问题 |

### 打包里踩过的坑

这几处是"源码能跑、打包就废"的典型位置，改动时务必留意：

| 问题 | 处理 |
| --- | --- |
| Node 跑不了 asar 里的 `.js` | `server/` 与 `public/` 通过 `extraResources` 复制到 `resources/` 下，运行时用 `process.resourcesPath` 定位，不用 asar 内路径 |
| 打包后 `process.execPath` 是 exe 不是 node | 用 `ELECTRON_RUN_AS_NODE=1` 让 exe 以纯 Node 模式跑服务端脚本 |
| electron-builder 26 默认关掉 `runAsNode` fuse | 必须在 `build.electronFuses.runAsNode` 显式打开，否则 spawn 服务静默失败、主窗口白屏 |
| preload 里拿不到 `app.isPackaged` | preload 在渲染进程，只有 `contextBridge`/`ipcRenderer`；资源路径由主进程算好，用 `ipcRenderer.sendSync` 取 |
| NSIS 不认 PNG 图标 | 必须生成真 `.ico`；`npm run icon` 会同时产出 `icon.png` 与多尺寸 `icon.ico`（16/24/32/48/64/128/256） |
| 相对路径 `../public/logos/` 在 asar 内失效 | 改用主进程下发的绝对 `file://` base URL |

### 校验打包产物

打包后务必**先停掉开发态的 5178 服务**，否则应用会走"复用已有服务"分支，测不到自己的 spawn 路径：

```powershell
# 停掉开发服务
Get-NetTCPConnection -LocalPort 5178 -State Listen | Stop-Process -Id {$_.OwningProcess} -Force
# 跑打包产物，验证它自己拉起服务
& ".\desktop\dist\win-unpacked\AgentPulse.exe"
# 另开窗口探活
Invoke-RestMethod http://127.0.0.1:5178/api/health
```

日志里出现 `[desktop] 服务就绪` 才说明 spawn 链路是通的。

### 图标

```bash
npm run icon   # 重新生成 desktop/icon.png 与 desktop/icon.ico
```

纯 Node 实现（zlib + 手写 PNG chunk + 手写 ICO 容器），不依赖任何图形库。

---

## 系统状态栏

主屏与悬浮窗的**最下方**各有一行本机实时占用，1.5 秒刷新一次，两个视图（实时 / 用量）下都常驻。

| 指标 | 口径 | 采集方式 |
| --- | --- | --- |
| **CPU** | 忙碌百分比 + 核心数 | `node:os` 的累计时间片做差分（首次会短暂等 220ms 再采一次，保证第一帧就是真实数字） |
| **内存** | 已用 / 总量 / 百分比 | `node:os` 的 `totalmem` / `freemem` |
| **网络** | ↓ 下载 / ↑ 上传 速率 + 累计流量 | 各平台的**累计字节计数器**做差分：Windows `netstat -e`、Linux `/proc/net/dev`、macOS `netstat -ib` |

三个指标各有自己的颜色（CPU 琥珀 / 内存紫 / 网络 绿）和一条进度条：

- CPU、内存的进度条就是百分比
- 网络没有"百分比的绝对上限"，进度条取的是**当前速率相对于滚动峰值的比例**，网络安静下来会自然归零

网络吞吐的采集有个细节：Windows 中文版的 `netstat` 输出是 **GBK** 编码，直接按 UTF-8 读会变成乱码、标签就匹配不上，所以这里先按 GBK 解码，失败再退回 UTF-8，并额外做了按位置取值的兜底。

---

## 界面

```
┌─────────────────────────────────────────────────────────┐
│ 顶栏    实时 / 用量切换 · 自动跟随开关 · 连接状态 · 时钟   │
├─────────────────────────────────────────────────────────┤
│ 指标条  活跃工具 · 运行中会话 · 运行中进程 · 历史会话 · 内存  │  ← 每张卡带迷你走势图
├─────────────────────────────────────────────────────────┤
│ 状态分布  ▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  │  ← 点色块筛选
│           ● 运行中 3   ● 空闲 13   ● 历史 25              │
├─────────────────────────────────────────────────────────┤
│ 工具条  [MiniMax Code 运行中][豆包 活跃][Antigravity 空闲]…  │  ← 点按筛选
├──────────────────────────────┬──────────────────────────┤
│ 活动流                        │  详情抽屉                 │
│  · 豆包 进程        运行中     │   状态 / 元信息 / 操作     │
│  · MiniMax 会话     运行中     │   实时消息流              │
│  · CodeBuddy 排查…  空闲       │                          │
└──────────────────────────────┴──────────────────────────┘
├─────────────────────────────────────────────────────────┤
│ 底栏   ●CPU 37% 8核  ●内存 24.2G 76%  ●网络 ↓21KB/s        │  ← 本机实时占用
└─────────────────────────────────────────────────────────┘
```

### 状态色谱

界面里**所有状态都用同一套颜色**，一眼可辨：

| 状态 | 颜色 | 判定 |
| --- | --- | --- |
| 运行中 | 翠绿 `#10B981` | 60 秒内有活动 |
| 活跃 | 琥珀 `#F59E0B` | 10 分钟内有活动 |
| 空闲 | 天蓝 `#3B82F6` | 24 小时内有活动 |
| 历史 | 石板 `#525C6E` | 更久之前 |
| 未激活 | 中性 `#64748B` | 已安装但没有活动记录 |

工具卡右上角的状态胶囊、活动卡的左侧 3px 状态竖条、状态分布带、悬浮窗的工具行，**全部复用这套色谱**——绿色就是正在跑，蓝色就是闲着，灰色就是历史遗留。

### 视觉体系

整体是 Linear / Vercel / Raycast 风格的**克制深色监控台**：

- **中性深色层级**：画布 `#0A0C10` → 卡片 `#12151C` → 悬停 `#171B24` → 选中 `#1C222E`，只用 1px 细边框分层，没有大面积光晕与彩色发光描边
- **高饱和色只留给状态本身**：状态圆点、状态胶囊、活动行左侧的 3px 指示条，其他一切都是中性灰
- **未激活的工具整体降到 0.5 不透明度**，视线先落在真正在跑的那几个上
- **所有会变化的数字开启 `tabular-nums`**，刷新时左右不抖
- **工具区是 4×2 网格**，8 个工具完整展示，不再出现名字被截断、右边缘卡片被切一半
- **活动行左侧 3px 状态竖条**替代了原来的全周长彩框；进程条目的完整命令行折叠成弱化的等宽次要行（悬停看全路径），会话摘要自动剥离 Markdown 符号
- **详情面板默认填充**：自动跟随开启时默认选中第一条运行中活动，不再留一大块空状态；手动关掉后不再自动顶回来
- **桌面端隐藏原生白色标题栏**，改用深色 `titleBarOverlay`，与界面融为一体

### 交互

- **点击任意活动 → 自动跳转**到右侧详情（URL 同步为 `#/a/<tool>:<id>`，可分享、可前进后退）
- **自动跟随**：开启后，只要有工具/会话开始运行，看板会自动跳到那条活动
- **工具条点按**即筛选该工具；顶部芯片可按 运行中 / 会话 / 进程 过滤；搜索框匹配标题、工具、路径、ID
- **状态分布带**点击任一色块即按该状态筛选，再点取消
- 窄屏（< 1120px）下详情自动变为右侧滑出抽屉；< 720px 指标条改为横向滑动，五个指标一个都不隐藏

---

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 当前全量快照 |
| GET | `/api/usage` | Token / 成本用量统计（含归档信息） |
| GET | `/api/system` | CPU / 内存 / 网络实时占用 |
| GET | `/api/stream` | SSE 实时推送，状态变化即下发 |
| GET | `/api/messages/:tool/:id` | 单条活动的消息明细 |
| POST | `/api/jump` | 唤起并聚焦 MiniMax Code（body: `{sessionId}`） |
| POST | `/api/workspace` | 在文件管理器中打开目录（body: `{path}`） |
| GET | `/api/health` | 存活探针 |

`/api/usage` 返回的关键字段：

```
totals      { input, output, cacheRead, cacheWrite, reasoning, calls, total }
cost        { usd, basis, pricedTokens, unpricedTokens }
cacheHitRate / byTool / byModel / bySession / byDay / byHour
heatmap     最近 26 周的按天用量
latency     { count, avgTtft, p90Ttft, avgDuration, p90Duration, samples[] }
context     各会话的上下文窗口占用
burn        { last1h, last24h, perMinute }
coverage    每个工具的 token / 延迟 / 上下文采集覆盖情况
archive     { file, days, oldest, newest }   按天归档概况
```

---

## 工具 Logo

工具条、活动卡、分摊榜、悬浮窗里，每个 AI Agent 都带自己的品牌 Logo，一眼分得清。

`public/logos/` 下共 **21 个**真实品牌图标（其余平台用品牌色首字母兜底）：

| 文件 | 工具 | 文件 | 工具 |
| --- | --- | --- | --- |
| `minimax-code.png` | MiniMax Code | `claude-code.png` | Claude Code |
| `codebuddy.png` | CodeBuddy | `codex.png` | Codex CLI |
| `gemini.png` | Gemini CLI | `antigravity.png` | Antigravity |
| `cursor.png` | Cursor | `trae.png` | Trae |
| `opencode.png` | OpenCode | `qwen.png` | Qwen |
| `cline.png` | Cline | `kimi.png` | Kimi |
| `glm.png` | GLM | `deepseek.png` | DeepSeek |
| `windsurf.png` | Windsurf | `copilot.png` | GitHub Copilot |
| `grok.png` | Grok | `droid.png` | Factory Droid |
| `openclaw.png` | OpenClaw | `zed.png` | Zed |

### 来源与授权

- 这些图标是**各厂商的商标 / 品牌资产**，著作权归各自公司所有，此处仅作**本机识别用途**的展示，不做任何商业分发
- 采集来源：本机已安装的第三方资源目录 `9router/app/public/providers/`（品牌方公开提供的 provider 图标），以及豆包客户端自身的 `app/Logo.png`
- **`claude-code.png` 单独说明**：用的是 Claude 的 **terracotta（`#D97757`）星芒标志**，矢量取自 Simple Icons 的 `claude` 条目（CC0 社区复刻，非 Anthropic 官方素材包），由 Chromium 光栅化为 256×256 透明 PNG。选它的依据是本机 `claude.exe`（Anthropic 官方 WinGet 包）内嵌图标就是这个有机风星芒。Claude Code 另有像素风阶梯星芒变体（Simple Icons `claudecode`），如需换用可覆盖同名文件
- **`minimax-code.png` 单独说明**：用的是 **MiniMax Code（MCode）产品图标**（蓝青渐变圆头），从本机 `MiniMax Code/resources/resources/icon.ico` 里提取 256×256 那一档。注意这不是 MiniMax 母品牌的图标（那是另一枚粉橙声波标记），两者容易混淆
- **图标均以「白底圆角图标块」形式展示**，这样深色 logo（windsurf / grok / cursor）在深色界面里也能看清
- 若要替换成自己偏好的版本：直接覆盖 `public/logos/<name>.png`，尺寸建议 64×64 以上透明 PNG
- 找不到对应 logo 的工具会**自动回退到首字母色块**，不会显示破图

---

## 关于"在桌面端打开"

MiniMax Code 注册了自定义协议 `minimax-cn://`，看板用它**唤起并聚焦桌面端**，同时把会话 ID 复制到剪贴板。

需要说明：当前桌面端版本的深链处理器只实现了"聚焦窗口"，`navigate` action 绑定的是订阅支付流程，**尚未提供按会话 ID 直达会话视图的能力**（已通过阅读其 `dist/main/modules/deeplink/` 实现确认）。因此这一跳的语义是"唤起应用 + 给出 ID"，而非直接落在该会话上。桌面端后续若补上会话级深链，本项目的 `server/jump.js` 只需改一行 URL 模板即可生效。

其他工具没有深链协议，看板提供的是"打开工作区"。

---

## 目录结构

```
package.json               脚本入口（start / desktop / icon …）
README.md
server/
  server.js                 HTTP + SSE 路由
  jump.js                   桌面端唤起 / 打开目录
  runtime-store.js          MiniMax Code 运行时只读数据层
  usage-store.js            按天用量归档（落盘 + 取大合并）
  system.js                 CPU / 内存 / 网络实时采集
  collectors/
    index.js                采集编排：合并进程层与会话层
    tools.js                工具注册表与进程特征
    processes.js            进程采集（全量 CIM 扫描，带缓存）
    common.js               状态判定与工具汇总
    claude-style.js         JSONL 会话解析（Claude Code 家族）
    claude-code.js          Claude Code 采集器
    codebuddy-style.js      CodeBuddy ACP 事件流解析
    codebuddy.js            CodeBuddy 采集器
    codex.js                Codex 采集器
    antigravity.js          Antigravity 采集器
    minimax.js              MiniMax Code 采集器
    usage.js                Token / 成本 / 延迟 / 上下文采集层
    pricing.js              定价表 + 成本来源标签
public/
  index.html  styles.css  app.js
  usage.js                 用量视图模块
  logos.js                 Logo 注册表与渲染
  logos/                   21 个品牌图标 PNG
desktop/
  package.json  main.js  preload.js
  widget.html  widget.css  widget.js
  make-icon.js             纯 Node 生成应用图标
  icon.png
```

---

## 安全性

- 全部数据源**只读**打开（SQLite `readOnly: true`、JSONL 只读），不会写入或干扰任何 AI 工具的状态
- 默认只监听 `127.0.0.1`，不对外暴露
- 不采集任何凭据、令牌或对话以外的敏感数据
- 进程命令行会显示在详情里（含参数），仅本机可见
- 桌面端页面带 CSP，禁止外部脚本与远程资源
- 归档与定价文件只写在 `~/.minimax/ai-agent-board/` 下（跟随 `--data-dir`）

### HTTP 接口加固

| 风险 | 处理 |
| --- | --- |
| 静态目录穿越 | 先 `decodeURIComponent`（畸形 URL → 400），再用 `path.relative` 判断是否越出 `public/`（`startsWith` 会把 `public-evil` 误判为合法） |
| 畸形 URL / 非法 JSON | `new URL()` 包 try/catch → 400；请求体解析失败明确返回 400，而不是静默当成 `{}` |
| 跨站请求（CSRF） | `POST /api/jump`、`/api/workspace` 校验 `Origin`，只接受回环来源 |
| 局域网暴露 | `--host` 非回环地址时，写操作直接禁用（403） |
| 参数错误 | `--port` 必须 1–65535，缺值时直接报错退出，不再静默用默认值 |
| 端口被占用 | `/api/health` 返回 `app: 'agentpulse'`，桌面端据此确认对面是本服务，避免连到别的程序 |

---

## 测试

```bash
npm test
```

零依赖（`node:test` + `node:assert/strict`），当前覆盖 31 个用例：

| 文件 | 覆盖内容 |
| --- | --- |
| `tests/jsonl-tail.test.js` | 增量读取、半行拼接、文件截断重读、并发不重复计数 |
| `tests/usage-store.test.js` | 逐字段取大、跨天求和、`prune` 裁剪、损坏文件降级、Codex 检查点持久化 |
| `tests/pricing.test.js` | 模型名归一化、长键优先匹配、无定价不猜价 |
| `tests/system-parse.test.js` | `netstat -e` 中英文输出、macOS `netstat -ib` 列偏移 |
| `tests/tools.test.js` | 进程识别不漏判、目录名含关键词不误判、正则安全 |
| `tests/large-file.test.js` | 现场生成 6.4MB Claude / 8.4MB CodeBuddy 会话，验证不丢弃、消息数精确、标题与最近动作可读 |

写测试时踩出的两个真实缺陷：`parseNetstatIb` 按固定列号取值，遇到 `lo0` 这类缺 Address 列的行会错位；`normalizeModel` 先替换空白再 trim，`' gpt-5 '` 会变成 `'-gpt-5-'`。

---

## 性能设计

| 位置 | 做法 | 收益 |
| --- | --- | --- |
| 进程扫描 | 常驻 `powershell.exe`（`-EncodedCommand` + stdin 触发），异常自动重拉，连续失败退回一次性执行 | 稳态 **180–220ms**/次，不再每次付进程冷启动与 Defender 扫描开销 |
| 用量采集 | `UsageCollector` 实例级互斥 + `server.js` 缓存 in-flight 合并 | 并发 10 次 `/api/usage` 只跑一次增量解析，token 不翻倍 |
| JSONL 偏移 | `JsonlTail.readNew` 串行化（offset 在 await 之后推进） | 消除并发读到同一段字节导致的重复计数 |
| SSE 广播 | `tick()` 防重入 + 写前检查 `writableEnded` | 慢盘时不堆积请求 |
| 桌面端轮询 | 全部窗口隐藏时暂停；用量 5s、系统 1.5s 分频；窗口显示立即补一次 | 托盘静默时不再空转三份请求 |
| Electron 前端 | 改吃主进程 `board:data` 推送，不再自己跑 SSE + usage + system | 同一份数据只拉一遍 |
| 前端计时 | 500ms 定时器只改"多久之前"的文本节点 | 详情面板不再每半秒重建，按钮点击稳定、文字可选 |
| SQLite / 文件缓存 | 会话与任务查询按 `(mtime,size)` 指纹缓存，未写入时只重算依赖时间的字段；会话解析按文件路径缓存；消息读取缓存 `sessionId → 路径`；定价表按 `pricing.json` mtime 缓存 | 避免每 1.2s 对消息表做两次全表 `GROUP BY`，避免重复遍历目录 |

---

## 新增一个工具的监控

1. 在 `server/collectors/tools.js` 追加一条工具定义（进程名 / 命令行特征 / 状态目录）
2. 若该工具有可解析的会话库，写一个 collector，导出 `{ id, label, accent, collect(), messages() }`
3. 在 `server/collectors/index.js` 的 `collectors` 数组里注册

进程层会立刻生效，无需改动前端。

若该工具也有 token 用量，在 `server/collectors/usage.js` 里补一段采集，并确认它写入的字段落在 `input / output / cacheRead / cacheWrite / reasoning` 之内即可——归档、定价、分摊、图表全都自动生效。

### 已收录的平台（共 32 个）

| 类别 | 工具 |
| --- | --- |
| **CLI agent** | Claude Code、Codex CLI、Gemini CLI、OpenCode、Aider、Goose、Amp、Crush、Kilo Code、Roo Code、Continue、Cody、iFlow、Qwen Code、Kimi CLI、GLM CLI、DeepSeek CLI、Grok CLI |
| **AI IDE** | MiniMax Code、Antigravity、Cursor、Windsurf、Trae、Zed、Kiro |
| **桌面助手** | 豆包、WorkBuddy、GitHub Copilot、Factory Droid、OpenClaw、Cline |

未安装的工具不会出现在工具卡里（靠 `TOOL_STATE_DIRS` 判断），所以收录未安装的平台不会污染界面。

`cmdlinePatterns` 的写法约定见 `tools.js` 顶部注释：**必须锚定到路径分隔符或可执行文件后缀**，不要用裸关键词——否则工作目录名里碰巧出现 `trae`/`amp` 就会把普通终端误判成 AI 工具（`tests/tools.test.js` 有对应的防误判用例）。

---

## 参考的开源项目

本项目的若干设计思路来自这些项目：

| 项目 | 借鉴点 |
| --- | --- |
| [ccusage](https://github.com/ryoppippi/ccusage) | token 分项口径（input / output / cache read / cache write） |
| [codeburn](https://github.com/getagentseal/codeburn) | 成本的**来源标签**（有价可算 / 无价不计）、上下文占用拆解 |
| [tokscale](https://github.com/junhoyeo/tokscale) | GitHub 式按周热力图、跨 agent 用量汇总 |
| token-monitor | 边缘悬浮窗（dock widget）、厂商 Logo |
| AgentLimits | 消耗速率（pace）指示 |
