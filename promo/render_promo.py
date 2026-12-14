"""
AgentPulse 宣传片渲染器。

1920x1080 / 30fps，逐帧用 PIL 画，原始帧直接管道给 ffmpeg 编码。
镜头切点全部落在 audio-map.json 的小节线上，底鼓能量驱动截图描边与底部脉搏条。

截图框与素材同宽高比（1920x1040），整幅素材永远完整显示：
镜头运动只作用在合成后的框上，不裁切界面内容，边缘文字不会被切掉。

用法：
    python render_promo.py            # 渲染全片 -> AgentPulse-promo.mp4
    python render_promo.py --preview  # 每个场景 3 帧静帧
    python render_promo.py --sheet    # 每 2 秒一帧的总览拼图
    python render_promo.py --at=3.5,12  # 指定时刻的静帧
"""
import json
import math
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).parent
ASSETS = ROOT / "assets"
OUT = ROOT / "AgentPulse-promo.mp4"
AMAP = json.loads((ROOT / "audio-map.json").read_text(encoding="utf-8"))
AUDIO = Path(AMAP["source_path"])

W, H, FPS = 1920, 1080, 30
DUR = AMAP["duration"]
BEATS = AMAP["beats"]
N = int(round(DUR * FPS))

# ------------------------------ 设计变量 ------------------------------

BG = (0, 0, 0)
HAIRLINE = (31, 31, 31)
BORDER = (41, 41, 41)
TEXT = (255, 255, 255)
TEXT2 = (161, 161, 170)
TEXT3 = (113, 113, 122)
MINT = (52, 211, 153)
BLUE = (59, 130, 246)

# ------------------------------ 版式 ------------------------------

# 截图框 1640x888，与素材 1920x1040 同宽高比：整幅素材完整显示，不裁切。
FRAME = (140, 26, 1780, 914)
RADIUS = 18
CAP_Y = 936
SUB_Y = 998
STRIP_Y = 1046
STRIP_X0, STRIP_X1 = 140, 1780

# ------------------------------ 字体 ------------------------------

FD = "C:/Windows/Fonts/"
F_DISPLAY = FD + "segoeuib.ttf"
F_UI = FD + "segoeui.ttf"
F_CJK = FD + "msyh.ttc"
F_CJK_B = FD + "msyhbd.ttc"
F_MONO = FD + "CascadiaMono.ttf"

_font_cache = {}


def font(path, size):
    key = (path, int(size))
    if key not in _font_cache:
        _font_cache[key] = ImageFont.truetype(path, int(size))
    return _font_cache[key]


def is_cjk(ch):
    o = ord(ch)
    return 0x2E80 <= o <= 0x9FFF or 0xF900 <= o <= 0xFAFF or 0xFF00 <= o <= 0xFFEF


def runs(text):
    """按 中/西文 切段，中文用雅黑，西文用 Segoe UI。"""
    out = []
    for ch in text:
        k = is_cjk(ch)
        if out and out[-1][0] == k:
            out[-1][1] += ch
        else:
            out.append([k, ch])
    return out


def text_width(text, size, bold=False, mono=False):
    w = 0
    for cjk, seg in runs(text):
        f = font(F_CJK_B if bold else F_CJK, size) if cjk else (
            font(F_MONO, size) if mono else font(F_DISPLAY if bold else F_UI, size)
        )
        w += f.getlength(seg)
    return w


def draw_text(d, xy, text, size, fill=TEXT, bold=False, mono=False, anchor="l", alpha=1.0):
    """anchor: l / c / r。alpha < 1 时向黑色淡出。"""
    if alpha <= 0.003:
        return 0
    total = text_width(text, size, bold, mono)
    x, y = xy
    if anchor == "c":
        x -= total / 2
    elif anchor == "r":
        x -= total
    col = tuple(int(c * alpha) for c in fill)
    for cjk, seg in runs(text):
        f = font(F_CJK_B if bold else F_CJK, size) if cjk else (
            font(F_MONO, size) if mono else font(F_DISPLAY if bold else F_UI, size)
        )
        d.text((x, y), seg, font=f, fill=col)
        x += f.getlength(seg)
    return total


# ------------------------------ 时间与缓动 ------------------------------


def bar_time(n):
    """第 n 小节（1 起）的起始秒。"""
    i = (n - 1) * 4
    return BEATS[i] if i < len(BEATS) else DUR


def beat_time(n):
    """第 n 拍（1 起）的起始秒。"""
    return BEATS[n - 1] if n - 1 < len(BEATS) else DUR


def clamp(v, lo=0.0, hi=1.0):
    return max(lo, min(hi, v))


def ease(t):
    t = clamp(t)
    return t * t * (3 - 2 * t)


def ease_out(t):
    t = clamp(t)
    return 1 - (1 - t) ** 3


def seg(t, t0, t1):
    """t 在 [t0,t1] 上的 0..1 进度。"""
    if t1 <= t0:
        return 1.0 if t >= t1 else 0.0
    return clamp((t - t0) / (t1 - t0))


def lerp(a, b, t):
    return a + (b - a) * t


def lerp_color(a, b, t):
    return tuple(int(round(lerp(a[i], b[i], t))) for i in range(3))


def env(name, t):
    arr = AMAP[name]
    i = int(t * AMAP["fps"])
    return arr[i] if 0 <= i < len(arr) else 0.0


def kick_pulse(t):
    """底鼓驱动的 0..1 脉冲。"""
    return clamp(env("env_low", t) * 1.25)


# ------------------------------ 品牌标记 ------------------------------

TRACE = [(36, 138), (100, 138), (124, 74), (150, 182), (172, 138), (196, 138)]
DOT = (214, 138)
DOT_R = 14
TRACE_W = 20


def trace_pts(box):
    x0, y0, s = box
    k = s / 256
    return [(x0 + px * k, y0 + py * k) for px, py in TRACE]


def path_len(pts):
    return sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))


def draw_trace(img, box, progress, alpha=1.0):
    """按进度画出脉搏折线，mint -> blue 渐变，端点与转角全圆。"""
    if progress <= 0 or alpha <= 0.003:
        return
    pts = trace_pts(box)
    total = path_len(pts)
    target = total * clamp(progress)
    k = box[2] / 256
    w = max(1, int(round(TRACE_W * k)))
    d = ImageDraw.Draw(img)
    r = w / 2
    acc = 0.0
    SUB = 24
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        sl = math.dist(a, b)
        if acc >= target:
            break
        for s in range(SUB):
            f0 = s / SUB
            f1 = (s + 1) / SUB
            p0 = (lerp(a[0], b[0], f0), lerp(a[1], b[1], f0))
            d0 = acc + sl * f0
            if d0 >= target:
                break
            f_end = min(f1, (target - acc) / sl) if sl > 0 else f1
            pe = (lerp(a[0], b[0], f_end), lerp(a[1], b[1], f_end))
            col = lerp_color(MINT, BLUE, clamp((d0 + sl * f0) / total))
            col = tuple(int(c * alpha) for c in col)
            d.line([p0, pe], fill=col, width=w)
            d.ellipse([p0[0] - r, p0[1] - r, p0[0] + r, p0[1] + r], fill=col)
            d.ellipse([pe[0] - r, pe[1] - r, pe[0] + r, pe[1] + r], fill=col)
        acc += sl
    col = tuple(int(c * alpha) for c in MINT)
    d.ellipse([pts[0][0] - r, pts[0][1] - r, pts[0][0] + r, pts[0][1] + r], fill=col)


def draw_dot(img, box, scale=1.0, alpha=1.0):
    """折线末端的圆点：全标唯一的白。"""
    if scale <= 0 or alpha <= 0.003:
        return
    x0, y0, s = box
    k = s / 256
    cx, cy = x0 + DOT[0] * k, y0 + DOT[1] * k
    r = DOT_R * k * scale
    col = tuple(int(c * alpha) for c in TEXT)
    ImageDraw.Draw(img).ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)


def draw_logo(img, box, trace_p=1.0, dot_s=1.0, alpha=1.0):
    draw_trace(img, box, trace_p, alpha)
    draw_dot(img, box, dot_s, alpha)


def fade_to_black(img, k):
    """k: 0 保持原样，1 全黑。"""
    if k <= 0.003:
        return
    img.paste(Image.new("RGB", (W, H), BG), (0, 0), Image.new("L", (W, H), int(255 * clamp(k))))


# ------------------------------ 截图贴图 ------------------------------

_shot_cache = {}
_layer_cache = {}
_scaled_cache = {}


def shot(name):
    """素材统一保留 RGBA：悬浮窗是透明底，转成 RGB 会把圆角填成黑块。"""
    if name not in _shot_cache:
        _shot_cache[name] = Image.open(ASSETS / name).convert("RGBA")
    return _shot_cache[name]


def frame_layer(name):
    """素材按截图框等比缩小后的圆角图层，只算一次。"""
    if name not in _layer_cache:
        src = shot(name)
        bw, bh = FRAME[2] - FRAME[0], FRAME[3] - FRAME[1]
        k = min(bw / src.size[0], bh / src.size[1])
        dw, dh = int(round(src.size[0] * k)), int(round(src.size[1] * k))
        im = src.resize((dw, dh), Image.LANCZOS) if src.size != (dw, dh) else src
        mask = Image.new("L", (dw, dh), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, dw - 1, dh - 1], RADIUS, fill=255)
        layer = Image.new("RGBA", (dw, dh), (0, 0, 0, 0))
        layer.paste(im.convert("RGB"), (0, 0), mask)
        _layer_cache[name] = layer
    return _layer_cache[name]


def scaled(name, s):
    """按倍率缩放素材（悬浮窗用），同一倍率只算一次。"""
    key = (name, round(s, 4))
    if key not in _scaled_cache:
        src = shot(name)
        _scaled_cache[key] = src.resize(
            (int(round(src.size[0] * s)), int(round(src.size[1] * s))), Image.LANCZOS
        )
    return _scaled_cache[key]


def draw_shot(img, name, t, local, dur, entry=0.42, rise=16, punch=0.035, push=0.012, alpha=1.0):
    """
    整幅素材完整显示，镜头运动只作用在合成后的框上。

    entry / rise / punch：切入时的回落与上浮，落在小节线上。
    push：整个镜头里极缓慢的推近（1.0 -> 1+push）。
    """
    layer = frame_layer(name)
    lw, lh = layer.size
    p = ease_out(seg(local, 0.0, entry))
    s = (1.0 + punch * (1 - p)) * (1.0 + push * ease(clamp(local / dur)) if dur > 0 else 1.0)
    dy = (1 - p) * rise
    lay = layer.resize((int(round(lw * s)), int(round(lh * s))), Image.LANCZOS) if abs(s - 1) > 1e-4 else layer
    cx = (FRAME[0] + FRAME[2]) / 2
    cy = (FRAME[1] + FRAME[3]) / 2 + dy
    x0 = int(round(cx - lay.size[0] / 2))
    y0 = int(round(cy - lay.size[1] / 2))
    a = lay.getchannel("A")
    if alpha < 0.999:
        a = a.point(lambda v: int(v * alpha))
    img.paste(lay.convert("RGB"), (x0, y0), a)
    # 描边跟着底鼓呼吸：底鼓越重越亮
    col = lerp_color(BORDER, (92, 98, 116), kick_pulse(t))
    ImageDraw.Draw(img).rounded_rectangle(
        [x0, y0, x0 + lay.size[0] - 1, y0 + lay.size[1] - 1],
        int(round(RADIUS * s)),
        outline=col,
        width=1,
    )


def draw_widget(img, name, cx, cy, local, k, cap, sub):
    """悬浮窗：自带透明通道，按 k 倍率显示（素材本身已是 3x 抓取）。"""
    p = ease_out(seg(local, 0.0, 0.42))
    lay = scaled(name, k * (1.0 + 0.05 * (1 - p)))
    x0 = int(round(cx - lay.size[0] / 2))
    y0 = int(round(cy - lay.size[1] / 2 + (1 - p) * 14))
    img.paste(lay.convert("RGB"), (x0, y0), lay.getchannel("A").point(lambda v: int(v * p)))
    caption(img, cap, sub, local)


# ------------------------------ 字幕与脉搏条 ------------------------------


def caption(img, text, sub, local, y=CAP_Y):
    """截图框下方的字幕：主句 + 补充，不压在截图上。"""
    a = ease(seg(local, 0.05, 0.4))
    if a <= 0:
        return
    d = ImageDraw.Draw(img)
    dy = (1 - a) * 14
    draw_text(d, (W / 2, y + dy), text, 50, TEXT, bold=True, anchor="c", alpha=a)
    if sub:
        draw_text(d, (W / 2, SUB_Y + dy), sub, 24, TEXT2, anchor="c", alpha=a * 0.92)


def _bar_energy():
    """每小节的低频能量均值，归一化到 0..1。"""
    fps = AMAP["fps"]
    low = AMAP["env_low"]
    out = []
    for n in range(1, 33):
        a = int(bar_time(n) * fps)
        b = min(len(low), int(bar_time(n + 1) * fps))
        out.append(sum(low[a:b]) / max(1, b - a))
    top = max(out) or 1.0
    return [v / top for v in out]


BAR_T = [bar_time(n) for n in range(1, 33)]
BAR_E = _bar_energy()


def draw_strip(img, t):
    """
    底部脉搏条：品牌折线的横版，随时间从左写到右。
    每个小节线上留一个脉冲，幅度取该小节的底鼓能量；头是品牌圆点。
    """
    d = ImageDraw.Draw(img)
    x0, x1, y = STRIP_X0, STRIP_X1, STRIP_Y
    span = x1 - x0
    d.line([(x0, y), (x1, y)], fill=(24, 24, 24), width=1)
    head = x0 + span * clamp(t / DUR)
    step = 6
    x = x0
    while x < head:
        xe = min(x + step, head)
        col = lerp_color(MINT, BLUE, (x - x0) / span)
        d.line([(x, y), (xe, y)], fill=tuple(int(c * 0.5) for c in col), width=1)
        x += step
    for i, bt in enumerate(BAR_T):
        if bt > t:
            break
        bx = x0 + span * (bt / DUR)
        amp = 5 + 11 * BAR_E[i]
        col = lerp_color(MINT, BLUE, (bx - x0) / span)
        d.line(
            [(bx - 7, y), (bx - 3, y), (bx - 1, y - amp), (bx + 2, y + amp * 0.55), (bx + 4, y), (bx + 7, y)],
            fill=col,
            width=2,
        )
    d.ellipse([head - 4, y - 4, head + 4, y + 4], fill=TEXT)


# ------------------------------ 场景 ------------------------------


def scene_hook(img, t, t0, t1):
    """小节 1-4：脉搏折线自己画出来，圆点落在拍子上，然后出字。"""
    d = ImageDraw.Draw(img)
    box = (W / 2 - 190, 230, 380)
    k = box[2] / 256
    p = ease(seg(t, beat_time(1), beat_time(3)))
    draw_trace(img, box, p)
    dot_t = seg(t, beat_time(4) - 0.05, beat_time(4) + 0.22)
    draw_dot(img, box, 1.0 + 0.35 * (1 - ease_out(dot_t)) if dot_t > 0 else 0.0, ease_out(dot_t))

    # 心跳环：第 5 拍起每拍从圆点扩散一圈
    cx, cy = box[0] + DOT[0] * k, box[1] + DOT[1] * k
    for b in range(5, 17):
        age = t - beat_time(b)
        if age < 0 or age > 0.5:
            continue
        q = age / 0.5
        r = DOT_R * k + 44 * ease_out(q)
        col = lerp_color(MINT, BLUE, q)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=tuple(int(c * (1 - q) * 0.6) for c in col), width=2)

    a = ease(seg(t, beat_time(5), beat_time(6)))
    if a > 0:
        draw_text(d, (W / 2, 660), "AgentPulse", 92, TEXT, bold=True, anchor="c", alpha=a)

    q = ease(seg(t, beat_time(9), beat_time(11)))
    if q > 0:
        draw_text(d, (W / 2, 830), "你的 AI 编程助手，此刻在干什么？", 42, TEXT2, anchor="c", alpha=q)

    fade_to_black(img, ease(seg(t, t1 - 0.4, t1)))


PLATFORMS = [
    "Claude Code", "Codex CLI", "CodeBuddy", "MiniMax Code", "Gemini CLI", "Antigravity",
    "Cursor", "Windsurf", "Trae", "Zed", "豆包", "OpenCode", "Cline", "GitHub Copilot",
    "Factory Droid", "OpenClaw", "Aider", "Qwen Code", "Kimi CLI", "GLM CLI",
    "DeepSeek CLI", "Goose", "WorkBuddy", "Grok CLI", "Amp", "Crush", "Kilo Code",
    "Kiro", "Roo Code", "Continue", "Cody", "iFlow CLI", "其他 AI 工具",
]


def scene_problem(img, t, t0, t1):
    """小节 5-8：33 个平台名按拍子逐个砸下来，计数同步往上走。"""
    d = ImageDraw.Draw(img)
    lt = t - t0
    n = len(PLATFORMS)
    land = beat_time(25) - beat_time(17)  # 本场景 8 拍落满

    cols = 7
    cw, ch = W / cols, 132
    top = 150
    for r in range((n + cols - 1) // cols):
        row = PLATFORMS[r * cols:(r + 1) * cols]
        if not row:
            break
        # 每行按自身条目数居中：末行只有 5 个时不会歪在左边
        x0 = (W - len(row) * cw) / 2
        for c, label in enumerate(row):
            i = r * cols + c
            age = lt - (i / n) * land
            if age < 0:
                break
            a = ease_out(clamp(age * 4.0))
            hot = 1 - clamp(age * 0.7)
            col = lerp_color(TEXT2, TEXT, hot)
            draw_text(d, (x0 + c * cw + cw / 2, top + r * ch + (1 - a) * 26), label, 27, col, anchor="c", alpha=a)

    # 计数：数字右对齐、标签左对齐，位数变化时整行不抖
    cnt = sum(1 for i in range(n) if lt - (i / n) * land >= 0)
    a2 = ease(seg(lt, 0.1, 0.5))
    if a2 > 0:
        label = "个 AI 平台"
        gap = 20
        num_w = text_width("33", 96, bold=True)
        left = W / 2 - (num_w + gap + text_width(label, 96, bold=True)) / 2
        draw_text(d, (left + num_w, 800), str(cnt), 96, TEXT, bold=True, anchor="r", alpha=a2)
        draw_text(d, (left + num_w + gap, 800), label, 96, TEXT, bold=True, anchor="l", alpha=a2)

    a3 = ease(seg(t, beat_time(27), beat_time(28)))
    if a3 > 0:
        draw_text(d, (W / 2, 930), "散落的会话 · 看不见的 token 账单", 36, TEXT2, anchor="c", alpha=a3)

    fade_to_black(img, ease(seg(t, t1 - 0.35, t1)))


def scene_reveal(img, t, t0, t1):
    """小节 9-12：看板从下方升起，整幅完整入画。"""
    p = ease_out(seg(t, t0, t0 + 1.1))
    draw_shot(img, "live.png", t, t - t0, t1 - t0, entry=1.1, rise=240, punch=0.03, push=0.02, alpha=p)

    d = ImageDraw.Draw(img)
    a = ease(seg(t, t0 + 0.5, t0 + 1.2))
    if a > 0:
        draw_text(d, (W / 2, CAP_Y), "一个看板，看清全部", 50, TEXT, bold=True, anchor="c", alpha=a)
        draw_text(d, (W / 2, SUB_Y), "实时 · 用量 · 悬浮窗，一个应用", 24, TEXT2, anchor="c", alpha=a * 0.92)


def two_shot(img, t, t0, t1, shots):
    """两段各占两小节，切点落在小节线上。"""
    half = (t1 - t0) / 2
    idx = min(1, int((t - t0) / half))
    local = (t - t0) - idx * half
    name, cap, sub = shots[idx]
    draw_shot(img, name, t, local, half)
    caption(img, cap, sub, local)


def scene_live(img, t, t0, t1):
    """小节 13-16：实时视图，指标卡与工具区各占两小节。"""
    two_shot(img, t, t0, t1, [
        ("live-kpi.png", "谁在跑", "实时 · 指标卡带趋势指示"),
        ("live-tools.png", "跑什么", "实时 · 工具卡片、活动流、进程详情一屏看完"),
    ])


def scene_usage(img, t, t0, t1):
    """小节 17-20：用量视图，先看构成，再看明细表。"""
    two_shot(img, t, t0, t1, [
        ("usage-donut.png", "每一分 token 都有出处", "用量 · token 构成与每日趋势"),
        ("usage-table.png", "成本一栏看得见", "用量 · 明细可切 AI Agent / 模型"),
    ])


def scene_heat(img, t, t0, t1):
    """小节 21-24：热力图，然后点选某天。"""
    two_shot(img, t, t0, t1, [
        ("usage-heat.png", "每天烧了多少，一眼看清", "热力图 · 近 52 周 · 点格子看当天明细"),
        ("usage-heat-day.png", "点一天，看清那天", "热力图 · 当日构成与按工具拆分"),
    ])


def scene_widget(img, t, t0, t1):
    """小节 25-28：悬浮窗三态，迷你 → 普通 → 穿透。"""
    d = ImageDraw.Draw(img)
    for gx in range(0, W, 80):
        d.line([(gx, 0), (gx, H)], fill=(13, 13, 13), width=1)
    for gy in range(0, H, 80):
        d.line([(0, gy), (W, gy)], fill=(13, 13, 13), width=1)

    cuts = [bar_time(25), bar_time(26), bar_time(28), bar_time(29)]
    idx = 0 if t < cuts[1] else (1 if t < cuts[2] else 2)
    local = t - cuts[idx]
    cx, cy = W / 2, 462
    if idx == 0:
        draw_widget(img, "widget-mini.png", cx, cy, local, 1.5, "常驻桌面，随时一瞥", "悬浮窗 · 迷你 214×60")
    elif idx == 1:
        draw_widget(img, "widget.png", cx, cy, local, 0.866, "一键展开全貌", "悬浮窗 · 普通 344×282")
    else:
        draw_widget(img, "widget-locked.png", cx, cy, local, 0.866, "穿透模式，不挡操作", "悬浮窗 · 锁定后鼠标直接穿过")


def scene_outro(img, t, t0, t1):
    """小节 29-32：品牌收尾。"""
    d = ImageDraw.Draw(img)
    box = (W / 2 - 130, 150, 260)
    a = ease(seg(t, t0, t0 + 0.6))
    draw_logo(img, box, 1.0, 1.0 + 0.25 * kick_pulse(t), a)

    b = ease(seg(t, t0 + 0.35, t0 + 1.0))
    if b > 0:
        draw_text(d, (W / 2, 400), "AgentPulse", 110, TEXT, bold=True, anchor="c", alpha=b)

    c = ease(seg(t, t0 + 0.8, t0 + 1.4))
    if c > 0:
        draw_text(d, (W / 2, 580), "本机所有 AI 编程 / 助理工具的运行状态", 38, TEXT2, anchor="c", alpha=c)

    # 三条特性按本场景的拍子依次出现（每两拍一条），最后落 GitHub 地址
    feats = ["零依赖", "全程只读", "数据不出本机"]
    for i, f in enumerate(feats):
        e = ease(seg(t, beat_time(115 + i * 2), beat_time(116 + i * 2)))
        if e > 0:
            draw_text(d, (W / 2 + (i - 1) * 300, 720), f, 34, TEXT, bold=True, anchor="c", alpha=e)

    g = ease(seg(t, beat_time(121), beat_time(122)))
    if g > 0:
        draw_text(d, (W / 2, 840), "github.com/jiahaowu-git/AgentPulse", 26, TEXT3, anchor="c", alpha=g)


SCENES = [
    (1, 5, scene_hook),
    (5, 9, scene_problem),
    (9, 13, scene_reveal),
    (13, 17, scene_live),
    (17, 21, scene_usage),
    (21, 25, scene_heat),
    (25, 29, scene_widget),
    (29, 33, scene_outro),
]


def render_frame(i):
    t = i / FPS
    img = Image.new("RGB", (W, H), BG)
    for b0, b1, fn in SCENES:
        t0, t1 = bar_time(b0), bar_time(b1)
        if t0 <= t < t1 or (b1 == 33 and t >= t0):
            fn(img, t, t0, t1)
            break
    else:
        if t < bar_time(1):
            scene_hook(img, t, bar_time(1), bar_time(5))
    draw_strip(img, t)
    return img


# ------------------------------ 输出 ------------------------------


def _save(img, path):
    img.save(path)
    print(f"  {path.name}")


def main():
    outdir = ROOT / "preview"
    outdir.mkdir(exist_ok=True)

    if "--sheet" in sys.argv:
        # 每 2 秒一帧的总览拼图，用来看整片节奏与版式
        times = [min(DUR - 0.05, k * 2.0 + 1.0) for k in range(30)]
        cols, tw, th = 5, 384, 216
        sheet = Image.new("RGB", (cols * tw, ((len(times) + cols - 1) // cols) * th), (20, 20, 20))
        d = ImageDraw.Draw(sheet)
        for k, t in enumerate(times):
            im = render_frame(int(t * FPS)).resize((tw - 2, th - 2), Image.LANCZOS)
            x, y = (k % cols) * tw, (k // cols) * th
            sheet.paste(im, (x + 1, y + 1))
            d.text((x + 6, y + 4), f"{t:.1f}s", font=font(F_MONO, 16), fill=(255, 220, 90))
        _save(sheet, outdir / "_sheet.png")
        return

    arg = next((a for a in sys.argv if a.startswith("--at=")), None)
    if arg:
        for s in arg[5:].split(","):
            t = float(s)
            _save(render_frame(int(t * FPS)), outdir / f"at_{t:06.2f}.png")
        return

    if "--preview" in sys.argv:
        for b0, b1, fn in SCENES:
            t0, t1 = bar_time(b0), bar_time(b1)
            for k, frac in enumerate((0.25, 0.55, 0.9)):
                t = t0 + (t1 - t0) * frac
                _save(render_frame(int(t * FPS)), outdir / f"{fn.__name__}_{k}.png")
        return

    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
        "-i", str(AUDIO),
        "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-shortest", "-movflags", "+faststart",
        str(OUT),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for i in range(N):
        proc.stdin.write(render_frame(i).tobytes())
        if i % 150 == 0:
            print(f"  {i}/{N}", flush=True)
    proc.stdin.close()
    proc.wait()
    print(f"完成 -> {OUT}  (exit={proc.returncode})")


if __name__ == "__main__":
    main()
