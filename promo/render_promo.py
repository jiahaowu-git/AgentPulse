"""
AgentPulse 宣传片渲染器 v3。

节奏：beat-map.json（127 BPM 动态规划拍点；drop 第 33 拍 15.93s，break 第 97 拍 46.17s）。
画质：1920x1080 / 30fps，PIL + numpy 逐帧，管道给 ffmpeg。

时间线：
   0.00– 0.26  黑场
   0.26– 7.92  片头：全屏脉搏 → AgentPulse → 提问
   7.92–15.47  铺垫：33 个平台胶囊按 16 分音符逐个落下，计数 + 推近 + 频闪
  15.47–15.93  黑场两句结论
  15.93–46.17  Drop：16 个镜头（每小节 4 拍切一个），3D 透视面板 + 鼓点脉冲 + 括角标注
  46.17–60.03  收束：品牌锁定 → 三条原则 → 三处都在 → GitHub → 终幕

用法：
  python render_promo.py             渲染全片
  python render_promo.py --preview   采样静帧到 preview/v3/
  python render_promo.py --at=15.93,16.5
  python render_promo.py --sheet     30 帧总览拼图
"""
import bisect
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageFont

ROOT = Path(__file__).parent
ASSETS = ROOT / "assets"
METRICS = ROOT / "metrics"
OUT = ROOT / "AgentPulse-promo.mp4"
PREVIEW = ROOT / "preview" / "v3"

BM = json.loads((ROOT / "beat-map.json").read_text(encoding="utf-8"))
AF = np.load(ROOT / "audio-frames.npz")
AUDIO = Path(json.loads((ROOT / "audio-map.json").read_text(encoding="utf-8"))["source_path"])

W, H, FPS = 1920, 1080, 30
N = BM["frames"]
DUR = BM["duration"]
BEATS = BM["beats"]
BW = BM["beat_weight"]
NB = len(BEATS)
PERIOD = BM["beat_period"]
DROP = BM["sections"]["drop_beat"]      # 33
BREAK = BM["sections"]["break_beat"]    # 97

SPEC = AF["spec"]
LOW = AF["low"]

# ------------------------------ 设计变量 ------------------------------

TEXT = (255, 255, 255)
TEXT2 = (168, 168, 178)
TEXT3 = (116, 116, 126)
MINT = (52, 211, 153)
BLUE = (59, 130, 246)
INK = (13, 14, 18)
HAIR = (28, 28, 34)
RIM = (46, 50, 64)

HUD_Y = 988

# ------------------------------ 字体 ------------------------------

FD = "C:/Windows/Fonts/"
F_DISPLAY = FD + "segoeuib.ttf"
F_UI = FD + "segoeui.ttf"
F_CJK = FD + "msyh.ttc"
F_CJK_B = FD + "msyhbd.ttc"
F_MONO = FD + "CascadiaMono.ttf"

_fc = {}


def font(path, size):
    key = (path, int(size))
    if key not in _fc:
        _fc[key] = ImageFont.truetype(path, int(size))
    return _fc[key]


def is_cjk(ch):
    o = ord(ch)
    return 0x2E80 <= o <= 0x9FFF or 0xF900 <= o <= 0xFAFF or 0xFF00 <= o <= 0xFFEF


def runs(text):
    out = []
    for ch in text:
        k = is_cjk(ch)
        if out and out[-1][0] == k:
            out[-1][1] += ch
        else:
            out.append([k, ch])
    return out


def font_for(cjk, size, bold, mono=False):
    if cjk:
        return font(F_CJK_B if bold else F_CJK, size)
    if mono:
        return font(F_MONO, size)
    return font(F_DISPLAY if bold else F_UI, size)


def text_w(text, size, bold=False, mono=False):
    total = 0.0
    for cjk, seg in runs(text):
        total += font_for(cjk, size, bold, mono).getlength(seg)
    return total


def draw_text(d, x, ybase, text, size, fill=TEXT, bold=False, mono=False, anchor="l", alpha=1.0):
    if alpha <= 0.004 or size < 4 or not text:
        return 0
    total = text_w(text, size, bold, mono)
    if anchor == "c":
        x -= total / 2
    elif anchor == "r":
        x -= total
    col = tuple(int(c * alpha) for c in fill)
    for cjk, seg in runs(text):
        f = font_for(cjk, size, bold, mono)
        d.text((x, ybase), seg, font=f, fill=col, anchor="ls")
        x += f.getlength(seg)
    return total


def parse_rich(text):
    """*星号* 包住的部分用薄荷色。"""
    parts = []
    cur = ""
    mint = False
    for ch in text:
        if ch == "*":
            if cur:
                parts.append((cur, MINT if mint else TEXT))
                cur = ""
            mint = not mint
        else:
            cur += ch
    if cur:
        parts.append((cur, MINT if mint else TEXT))
    return parts


def rich_w(parts, size, bold=True):
    return sum(text_w(t, size, bold) for t, _ in parts)


def draw_rich(d, x, ybase, parts, size, bold=True, anchor="l", alpha=1.0, rise=0.0):
    total = rich_w(parts, size, bold)
    if anchor == "c":
        x -= total / 2
    elif anchor == "r":
        x -= total
    for txt, col in parts:
        x += draw_text(d, x, ybase + rise, txt, size, col, bold=bold, alpha=alpha)
    return total


def draw_stagger(img, cx, baseline, parts, size, t, t0, per=0.03, rise=28, bold=True, alpha=1.0):
    """逐字错峰上浮入场，整体水平居中于 cx。"""
    if t < t0 or alpha <= 0.004:
        return
    if isinstance(parts, str):
        parts = [(parts, TEXT)]
    d = ImageDraw.Draw(img)
    glyphs = []
    for txt, col in parts:
        for ch in txt:
            f = font_for(is_cjk(ch), size, bold, False)
            glyphs.append((ch, f, col, f.getlength(ch)))
    total = sum(g[3] for g in glyphs)
    x = cx - total / 2
    for i, (ch, f, col, w) in enumerate(glyphs):
        p = ease_out(clamp((t - t0 - i * per) / 0.26))
        if p > 0:
            a = p * alpha
            c = tuple(int(v * a) for v in col)
            d.text((x, baseline + (1 - p) * rise), ch, font=f, fill=c, anchor="ls")
        x += w


# ------------------------------ 时间与缓动 ------------------------------


def bt(i):
    if i < NB:
        return BEATS[i]
    return BEATS[-1] + (i - NB + 1) * PERIOD


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def seg(t, t0, t1):
    if t1 <= t0:
        return 1.0 if t >= t1 else 0.0
    return clamp((t - t0) / (t1 - t0))


def ease(t):
    t = clamp(t)
    return t * t * (3 - 2 * t)


def ease_out(t):
    t = clamp(t)
    return 1 - (1 - t) ** 3


def ease_in(t):
    t = clamp(t)
    return t ** 3


def ease_in_out(t):
    t = clamp(t)
    return 4 * t * t * t if t < 0.5 else 1 - (-2 * t + 2) ** 3 / 2


def ease_out_back(t, s=1.70158):
    t = clamp(t)
    t -= 1
    return t * t * ((s + 1) * t + s) + 1


def lerp(a, b, t):
    return a + (b - a) * t


def lerp_color(a, b, t):
    t = clamp(t)
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def beat_decay(t, decay=0.20):
    j = bisect.bisect_right(BEATS, t) - 1
    if j < 0:
        return 0.0
    dt = t - BEATS[j]
    if dt > decay:
        return 0.0
    return max(0.0, 1 - dt / decay) ** 2 * BW[j]


# ------------------------------ 背景 ------------------------------


def make_bg(grid=True, dim=1.0):
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    # 深色底：中央压暗（让悬浮面板更跳），环境光只留在四角
    arr = np.zeros((H, W, 3), dtype=np.float32)
    arr[..., 0] = 5.0
    arr[..., 1] = 5.0
    arr[..., 2] = 7.0
    f1 = np.exp(-(((xx - W * 0.04) / (W * 0.36)) ** 2 + ((yy + H * 0.04) / (H * 0.40)) ** 2))
    arr += f1[..., None] * np.array([12.0, 20.0, 38.0], dtype=np.float32)
    f2 = np.exp(-(((xx - W * 0.99) / (W * 0.34)) ** 2 + ((yy - H * 1.02) / (H * 0.38)) ** 2))
    arr += f2[..., None] * np.array([4.0, 24.0, 18.0], dtype=np.float32)
    # 顶部中央一束窄光，只照亮标题区
    f3 = np.exp(-(((xx - W * 0.5) / (W * 0.17)) ** 2)) * np.clip(1 - yy / (H * 0.42), 0, 1) ** 2
    arr += f3[..., None] * np.array([11.0, 13.0, 18.0], dtype=np.float32)
    # 点阵
    if grid:
        dx = (xx.astype(np.int32) % 48) < 2
        dy = (yy.astype(np.int32) % 48) < 2
        mask = dx & dy
        arr[mask] += np.array([13.0, 13.0, 17.0], dtype=np.float32)
    # 暗角
    r = np.sqrt(((xx - W / 2) / (W * 0.62)) ** 2 + ((yy - H / 2) / (H * 0.62)) ** 2)
    vig = np.clip(1.0 - 0.45 * np.clip(r - 0.5, 0, 1) ** 1.3, 0.35, 1.0)
    arr *= vig[..., None] * dim
    arr = np.clip(arr, 0, 255).astype(np.uint8)
    return Image.fromarray(arr, "RGB")


BG_DARK = make_bg(grid=False)
BG_GRID = make_bg(grid=True)
WHITE = Image.new("RGB", (W, H), (255, 255, 255))
BLACK = Image.new("RGB", (W, H), (0, 0, 0))

_DOF = {}


def dof_bg(name, strength=0.75):
    """界面截图提亮拉伸后重度虚化，作为背景散景，给前景面板做景深。"""
    key = (name, strength)
    if key not in _DOF:
        src = asset(name).convert("RGB")
        sw, sh = src.size
        k = max(W / sw, H / sh) * 1.12
        im = src.resize((max(W, int(sw * k)), max(H, int(sh * k))), Image.Resampling.BILINEAR)
        x0 = (im.size[0] - W) // 2
        y0 = (im.size[1] - H) // 2
        im = im.crop((x0, y0, x0 + W, y0 + H))
        # 界面本身太暗（均值 12），先拉伸色阶再虚化，散景才有可见的光斑层次
        arr = np.asarray(im).astype(np.float32)
        st = np.clip((arr - 12.0) * 5.0 * 1.25, 0, 255).astype(np.uint8)
        small = Image.fromarray(st, "RGB").resize((W // 10, H // 10), Image.Resampling.BOX)
        small = small.filter(ImageFilter.GaussianBlur(3.0))
        big = small.resize((W, H), Image.Resampling.BICUBIC)
        _DOF[key] = Image.blend(BG_GRID, big, strength)
    return _DOF[key].copy()


# ------------------------------ 品牌标记 ------------------------------

TRACE = [(36, 138), (100, 138), (124, 74), (150, 182), (172, 138), (196, 138)]
DOT = (214, 138)
DOT_R = 14
TRACE_W = 20


def trace_pts(box):
    x0, y0, s = box
    k = s / 256
    return [(x0 + px * k, y0 + py * k) for px, py in TRACE]


def draw_trace(img, box, progress, alpha=1.0):
    if progress <= 0.002 or alpha <= 0.004:
        return
    pts = trace_pts(box)
    seglens = [math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]
    total = sum(seglens)
    target = total * clamp(progress)
    k = box[2] / 256
    w = max(1, int(round(TRACE_W * k)))
    d = ImageDraw.Draw(img)
    r = w / 2
    acc = 0.0
    SUB = 16
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        sl = seglens[i]
        if acc >= target:
            break
        for s in range(SUB):
            f0 = s / SUB
            f1 = (s + 1) / SUB
            d0 = acc + sl * f0
            if d0 >= target:
                break
            f_end = min(f1, (target - acc) / sl) if sl > 0 else f1
            p0 = (lerp(a[0], b[0], f0), lerp(a[1], b[1], f0))
            pe = (lerp(a[0], b[0], f_end), lerp(a[1], b[1], f_end))
            col = lerp_color(MINT, BLUE, d0 / total)
            col = tuple(int(c * alpha) for c in col)
            d.line([p0, pe], fill=col, width=w)
            d.ellipse([p0[0] - r, p0[1] - r, p0[0] + r, p0[1] + r], fill=col)
            d.ellipse([pe[0] - r, pe[1] - r, pe[0] + r, pe[1] + r], fill=col)
        acc += sl


def draw_dot(img, box, scale=1.0, alpha=1.0):
    if scale <= 0 or alpha <= 0.004:
        return
    x0, y0, s = box
    k = s / 256
    cx, cy = x0 + DOT[0] * k, y0 + DOT[1] * k
    r = DOT_R * k * scale
    col = tuple(int(c * alpha) for c in TEXT)
    ImageDraw.Draw(img).ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)


def draw_rings(img, cx, cy, r0, r1, t, beats, dur=0.55, alpha=0.75, width=2):
    d = ImageDraw.Draw(img)
    for b in beats:
        age = t - bt(b)
        if 0 <= age < dur:
            u = age / dur
            r = r0 + (r1 - r0) * ease_out(u)
            col = lerp_color(MINT, BLUE, u)
            a = (1 - u) ** 1.6 * alpha
            d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=tuple(int(c * a) for c in col), width=width)


# ------------------------------ 贴图与 3D 面板 ------------------------------

_ASSET = {}


def asset(name):
    if name not in _ASSET:
        _ASSET[name] = Image.open(ASSETS / name).convert("RGBA")
    return _ASSET[name]


def project_quad(w, h, ay, ax, rz=0.0, dist=2600.0):
    """绕 Y(ay)、X(ax) 旋转 + 透视投影 + 平面内旋转 rz，返回相对中心的 4 角 TL,TR,BR,BL。"""
    cy_, sy_ = math.cos(ay), math.sin(ay)
    cx_, sx_ = math.cos(ax), math.sin(ax)
    cr, sr = math.cos(rz), math.sin(rz)
    hw, hh = w / 2.0, h / 2.0
    out = []
    for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        x = sx * hw
        y = sy * hh
        x1 = x * cy_
        z1 = -x * sy_
        y1 = y * cx_ - z1 * sx_
        z2 = y * sx_ + z1 * cx_
        k = dist / (dist + z2)
        px, py = x1 * k, y1 * k
        out.append((px * cr - py * sr, px * sr + py * cr))
    return out


def homography(src_pts, dst_pts):
    A = []
    b = []
    for (x, y), (u, v) in zip(src_pts, dst_pts):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        b.append(u)
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y])
        b.append(v)
    h = np.linalg.solve(np.array(A, dtype=np.float64), np.array(b, dtype=np.float64))
    return np.append(h, 1.0).reshape(3, 3)


def panel_layer(name, crop, dw, dh, radius=18, rim=None, sheen=0.0, fade_bottom=0):
    """裁切 + 缩放 + 圆角（+ 玻璃反光 + 底部渐隐），返回 RGBA 面板。"""
    src = asset(name)
    sw, sh = src.size
    x0, y0, x1, y1 = [int(round(v)) for v in crop]
    x0 = max(0, min(sw - 8, x0))
    y0 = max(0, min(sh - 8, y0))
    x1 = max(x0 + 4, min(sw, x1))
    y1 = max(y0 + 4, min(sh, y1))
    img = src.crop((x0, y0, x1, y1))
    dw, dh = max(8, int(round(dw))), max(8, int(round(dh)))
    if img.size != (dw, dh):
        img = img.resize((dw, dh), Image.Resampling.LANCZOS)
    img = img.convert("RGBA")
    transparent = img.getchannel("A").getextrema()[0] < 250
    if not transparent:
        # 深色界面在视频里提亮 10%，和压暗的背景拉开反差
        img = ImageEnhance.Brightness(img.convert("RGB")).enhance(1.10).convert("RGBA")
        mask = Image.new("L", (dw, dh), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, dw - 1, dh - 1], radius, fill=255)
        if fade_bottom > 0:
            # 底部渐隐：截断的列表行溶进夜色里，而不是硬切
            fb = min(dh - 8, int(fade_bottom))
            grad = Image.new("L", (1, dh), 255)
            gd = ImageDraw.Draw(grad)
            for yy in range(fb):
                gd.point((0, dh - fb + yy), fill=int(255 * (1 - (yy + 1) / fb) ** 1.2))
            mask = ImageChops.multiply(mask, grad.resize((dw, dh), Image.Resampling.NEAREST))
        img.putalpha(mask)
        rd = ImageDraw.Draw(img)
        if rim:
            rd.rounded_rectangle([0, 0, dw - 1, dh - 1], radius, outline=rim, width=2)
        # 顶边高光：像光打在玻璃上缘
        rd.line([(radius + 2, 1), (dw - radius - 2, 1)], fill=(190, 206, 232, 230), width=2)
    if sheen > 0:
        ov = Image.new("RGBA", (dw, dh), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        s1 = int(255 * sheen)
        od.polygon([(0, 0), (int(dw * 0.52), 0), (int(dw * 0.26), dh), (0, dh)], fill=(255, 255, 255, s1))
        od.polygon([(int(dw * 0.60), 0), (int(dw * 0.67), 0), (int(dw * 0.41), dh), (int(dw * 0.34), dh)],
                   fill=(255, 255, 255, int(s1 * 0.6)))
        ov.putalpha(ImageChops.multiply(ov.getchannel("A"), img.getchannel("A")))
        img = Image.alpha_composite(img, ov)
    return img


def draw_persp(base, layer, cx, cy, ay, ax, rz=0.0, alpha=1.0, shadow=0.70, dist=2600.0, halo=0.0):
    """把 RGBA 面板按透视贴到 base，返回映射信息（用于把素材坐标投影到画布）。"""
    if alpha <= 0.004:
        return None
    dw, dh = layer.size
    pts = project_quad(dw, dh, ay, ax, rz, dist)
    dst_abs = [(cx + px, cy + py) for px, py in pts]
    xs = [p[0] for p in dst_abs]
    ys = [p[1] for p in dst_abs]
    bx0 = int(math.floor(min(xs))) - 3
    by0 = int(math.floor(min(ys))) - 3
    bx1 = int(math.ceil(max(xs))) + 3
    by1 = int(math.ceil(max(ys))) + 3
    bw, bh = max(8, bx1 - bx0), max(8, by1 - by0)
    if halo > 0:
        # 面板背后的柔和环境光晕：小图模糊再放大，成本很低
        hs = 10
        sw_, sh_ = max(8, bw // hs), max(8, bh // hs)
        hm = Image.new("L", (sw_, sh_), 0)
        ImageDraw.Draw(hm).rounded_rectangle(
            [max(1, sw_ // 10), max(1, sh_ // 10), sw_ - max(1, sw_ // 10), sh_ - max(1, sh_ // 10)],
            max(2, min(sw_, sh_) // 6), fill=int(255 * halo * alpha),
        )
        hm = hm.filter(ImageFilter.GaussianBlur(max(1.5, sw_ * 0.045)))
        pad = int(bw * 0.60)
        big = hm.resize((bw + pad * 2, bh + pad * 2), Image.Resampling.BILINEAR)
        base.paste((26, 78, 104), (bx0 - pad, by0 - pad + 14), big)
    src_pts = [(0, 0), (dw, 0), (dw, dh), (0, dh)]
    dst_local = [(p[0] - bx0, p[1] - by0) for p in dst_abs]
    Hs = homography(src_pts, dst_local)
    Hi = np.linalg.inv(Hs)
    Hi /= Hi[2, 2]
    coeffs = tuple(float(v) for v in Hi.flatten()[:8])
    out = layer.transform((bw, bh), Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC)
    a = out.getchannel("A")
    if shadow > 0:
        sw, sh = max(4, bw // 8), max(4, bh // 8)
        sm = a.resize((sw, sh), Image.Resampling.BOX).filter(ImageFilter.GaussianBlur(3.0))
        big = sm.resize((bw, bh), Image.Resampling.BILINEAR).point(lambda v: int(v * shadow))
        base.paste((0, 0, 0), (bx0, by0 + 36), big)
    if alpha < 0.999:
        a = a.point(lambda v: int(v * alpha))
    base.paste(out.convert("RGB"), (bx0, by0), a)
    return {"Hs": Hs, "bx0": bx0, "by0": by0, "dw": dw, "dh": dh}


def proj_point(info, mx, my, crop):
    kx = info["dw"] / (crop[2] - crop[0])
    ky = info["dh"] / (crop[3] - crop[1])
    sx = (mx - crop[0]) * kx
    sy = (my - crop[1]) * ky
    v = info["Hs"] @ np.array([sx, sy, 1.0])
    return (v[0] / v[2] + info["bx0"], v[1] / v[2] + info["by0"])


def proj_rect(info, crop, mx0, my0, mx1, my1):
    x0, y0 = max(mx0, crop[0]), max(my0, crop[1])
    x1, y1 = min(mx1, crop[2]), min(my1, crop[3])
    if x1 - x0 < 8 or y1 - y0 < 8:
        return None
    pts = [
        proj_point(info, x0, y0, crop), proj_point(info, x1, y0, crop),
        proj_point(info, x1, y1, crop), proj_point(info, x0, y1, crop),
    ]
    return (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))


def fit_persp(cw, ch, box, ay, ax, rz=0.0, pad=8):
    bx0, by0, bx1, by1 = box
    bw, bh = bx1 - bx0, by1 - by0
    s = min(bw / cw, bh / ch) * 0.93
    for _ in range(4):
        pts = project_quad(cw * s, ch * s, ay, ax, rz)
        ex = max(abs(p[0]) for p in pts)
        ey = max(abs(p[1]) for p in pts)
        s *= min((bw / 2 - pad) / ex, (bh / 2 - pad) / ey)
    return cw * s, ch * s


# ------------------------------ DOM 坐标 ------------------------------

_METRICS = {}


def metric_rect(mfile, sel, idx):
    if mfile not in _METRICS:
        p = METRICS / f"{mfile}.json"
        _METRICS[mfile] = json.loads(p.read_text(encoding="utf-8"))["out"] if p.exists() else []
    for o in _METRICS[mfile]:
        if o["sel"] == sel and o["i"] == idx:
            return o
    return None


# ------------------------------ 标注 ------------------------------


def draw_bracket(img, rect, p, color=MINT):
    if p <= 0 or not rect:
        return
    x0, y0, x1, y1 = rect
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    e = ease_out(p)
    k = lerp(1.06, 1.0, e)
    rx0 = cx - (cx - x0) * k
    rx1 = cx + (x1 - cx) * k
    ry0 = cy - (cy - y0) * k
    ry1 = cy + (y1 - cy) * k
    col = tuple(int(c * e) for c in color)
    d = ImageDraw.Draw(img)
    L = int(min(28, max(10, (rx1 - rx0) / 4), max(10, (ry1 - ry0) / 4)))
    for px, py, sx, sy in ((rx0, ry0, 1, 1), (rx1, ry0, -1, 1), (rx0, ry1, 1, -1), (rx1, ry1, -1, -1)):
        d.line([(px, py), (px + sx * L, py)], fill=col, width=4)
        d.line([(px, py), (px, py + sy * L)], fill=col, width=4)


def draw_tag_row(img, t, t0, tags, x_right=1848, ybase=130, size=24):
    """右上角一排标签（小色点 + 文字）。"""
    d = ImageDraw.Draw(img)
    gap = 30
    items = []
    for label, boff in tags:
        w = 24 + text_w(label, size, bold=True)
        items.append((w, label, boff))
    total = sum(w for w, _, _ in items) + gap * (len(items) - 1)
    x = x_right - total
    for w, label, boff in items:
        tt = t0 + boff * PERIOD
        p = ease_out(seg(t, tt, tt + 0.26))
        if p > 0:
            dy = (1 - p) * 10
            d.rounded_rectangle([x, ybase - 15 + dy, x + 9, ybase - 6 + dy], radius=2,
                                fill=tuple(int(c * p) for c in MINT))
            draw_text(d, x + 20, ybase + dy, label, size, TEXT, bold=True, alpha=p)
        x += w + gap


def draw_tags_col(img, t, t0, tags, x, ybase, size=24):
    d = ImageDraw.Draw(img)
    for j, (label, boff) in enumerate(tags):
        tt = t0 + boff * PERIOD
        p = ease_out(seg(t, tt, tt + 0.26))
        if p <= 0:
            continue
        dy = (1 - p) * 10
        yb = ybase + j * 46 + dy
        d.rounded_rectangle([x, yb - 20, x + 9, yb - 11], radius=2, fill=tuple(int(c * p) for c in MINT))
        draw_text(d, x + 22, yb, label, size, TEXT, bold=True, alpha=p)


# ------------------------------ 后处理 ------------------------------


def chroma(img, dx):
    arr = np.asarray(img)
    out = arr.copy()
    if dx > 0:
        out[:, dx:, 0] = arr[:, :-dx, 0]
        out[:, :dx, 0] = arr[:, :1, 0]
        out[:, :-dx, 2] = arr[:, dx:, 2]
        out[:, -dx:, 2] = arr[:, -1:, 2]
    return Image.fromarray(out, "RGB")


def zoom_img(img, s, ox=0.0, oy=0.0):
    if abs(s - 1) < 1e-4 and abs(ox) < 0.01 and abs(oy) < 0.01:
        return img
    w2, h2 = max(W, int(round(W * s))), max(H, int(round(H * s)))
    big = img.resize((w2, h2), Image.Resampling.BILINEAR) if (w2, h2) != (W, H) else img
    x0 = (w2 - W) // 2 + int(round(ox))
    y0 = (h2 - H) // 2 + int(round(oy))
    x0 = max(0, min(w2 - W, x0))
    y0 = max(0, min(h2 - H, y0))
    return big.crop((x0, y0, x0 + W, y0 + H))


# ------------------------------ 布局框 ------------------------------

MARGIN = 72
TITLE_BASE = 132
SUB_BASE = 178
FULL_BOX = (300, 212, 1620, 962)
BAND_BOX = (126, 218, 1794, 966)
SPLIT_BOX = (664, 168, 1856, 984)
SPLIT_X = 76
FULL_CROP = (0, 0, 1920, 1040)


def draw_title(img, t, t0, title, sub):
    p = ease_out(seg(t, t0, t0 + 0.30))
    if p > 0:
        d = ImageDraw.Draw(img)
        dy = (1 - p) * 26
        # 左侧薄荷色指示条
        d.rectangle([MARGIN, 66 + dy, MARGIN + 5, 138 + dy], fill=tuple(int(c * p) for c in MINT))
        draw_rich(d, MARGIN + 22, TITLE_BASE + dy, parse_rich(title), 68, bold=True, alpha=p)
    if sub:
        p2 = ease_out(seg(t, t0 + 0.10, t0 + 0.40))
        if p2 > 0:
            d = ImageDraw.Draw(img)
            draw_text(d, MARGIN + 24, SUB_BASE + (1 - p2) * 18, sub, 25, TEXT2, alpha=p2)


def draw_split_text(img, t, t0, shot):
    d = ImageDraw.Draw(img)
    tag = shot.get("tag")
    lines = shot["title"]
    if isinstance(lines, str):
        lines = [lines]
    size = 96
    if tag:
        p = ease_out(seg(t, t0, t0 + 0.26))
        if p > 0:
            d.rectangle([SPLIT_X, 280, SPLIT_X + 5, 302], fill=tuple(int(c * p) for c in MINT))
            draw_text(d, SPLIT_X + 18, 302, tag, 22, MINT, bold=True, alpha=p)
    lh = 108
    n = len(lines)
    total = (n - 1) * lh
    base0 = 486 - total / 2 + 20
    last_base = base0
    for i, line in enumerate(lines):
        ti = t0 + i * 0.085
        p = ease_out(seg(t, ti, ti + 0.28))
        if p > 0:
            yb = base0 + i * lh + (1 - p) * 30
            draw_rich(d, SPLIT_X, yb, parse_rich(line), size, bold=True, alpha=p)
            last_base = base0 + i * lh
    acc = t0 + 0.22
    p = ease_out(seg(t, acc, acc + 0.32))
    if p > 0:
        ay = last_base + 36
        d.rectangle([SPLIT_X, ay, SPLIT_X + int(92 * p), ay + 5], fill=MINT)
    bullets = shot.get("bullets") or []
    by = last_base + 36 + 70
    for j, b in enumerate(bullets):
        p = ease_out(seg(t, acc + 0.18 + j * 0.14, acc + 0.46 + j * 0.14))
        if p > 0:
            yy = by + j * 48
            d.rectangle([SPLIT_X + 2, yy - 19, SPLIT_X + 10, yy - 11], fill=tuple(int(c * p) for c in MINT))
            draw_text(d, SPLIT_X + 26, yy + (1 - p) * 8, b, 27, TEXT2, alpha=p)
    return by + len(bullets) * 48 + 8


# ------------------------------ HUD ------------------------------

_SPEC_LIN = np.linspace(0, 47, 110)
_GRAD = [lerp_color(MINT, BLUE, i / 109) for i in range(110)]


def draw_hud(img, i, t, label, slide=1.0):
    oy = int(round((1 - slide) * 96))
    y0 = HUD_Y + oy
    if y0 >= H:
        return
    d = ImageDraw.Draw(img)
    d.rectangle([0, y0, W, H + 120], fill=(8, 8, 11))
    d.line([(0, y0), (W, y0)], fill=(34, 34, 42), width=1)
    # 顶部进度：全片时间线 + 每个拍点刻度
    xp = int(W * clamp(t / DUR))
    if xp > 0:
        d.line([(0, y0 + 1), (xp, y0 + 1)], fill=MINT, width=3)
    for b in BEATS:
        bx = int(W * b / DUR)
        passed = bx <= xp
        d.line([(bx, y0 + 2), (bx, y0 + (12 if passed else 8))], fill=(52, 211, 153) if passed else (44, 44, 54), width=1)
    # 品牌
    box = (72, y0 + 30, 34)
    draw_trace(img, box, 1.0)
    draw_dot(img, box, 1.0)
    draw_text(d, 118, y0 + 60, "AgentPulse", 24, TEXT, bold=True)
    d.line([(300, y0 + 28), (300, y0 + 74)], fill=(44, 44, 54), width=1)
    if label:
        draw_text(d, 320, y0 + 60, label, 23, TEXT2)
    # 频谱
    vals = np.interp(_SPEC_LIN, np.arange(48), SPEC[min(N - 1, i)])
    x0, x1 = 640, 1500
    pitch = (x1 - x0) / 110
    base_y = y0 + 78
    for b in range(110):
        v = float(vals[b])
        h = int(3 + v * 54)
        br = 0.32 + 0.68 * v
        c = tuple(int(ch * br) for ch in _GRAD[b])
        bx = int(x0 + b * pitch)
        d.rectangle([bx, base_y - h, bx + 6, base_y], fill=c)
    # 右侧
    nb = int(np.searchsorted(BEATS, t + 1e-4))
    draw_text(d, 1848, y0 + 44, "BPM 127", 18, TEXT3, mono=True, anchor="r")
    draw_text(d, 1848, y0 + 72, f"BEAT {nb:03d} / {NB}", 18, TEXT2, mono=True, anchor="r")


# ------------------------------ 片头 ------------------------------


def scene_intro(img, i, t):
    if t < bt(8):
        # ---- A：全屏脉搏 + 字标 ----
        box = (W / 2 - 220, 180, 440)
        k = box[2] / 256
        cx, cy = box[0] + DOT[0] * k, box[1] + DOT[1] * k
        d = ImageDraw.Draw(img)
        # 贯穿全屏的基线（示波器）
        d.line([(0, cy), (W, cy)], fill=(26, 29, 37), width=2)
        for gx in range(0, W, 96):
            d.line([(gx, cy - 10), (gx, cy + 10)], fill=(30, 33, 44), width=1)
        # 大扩散环
        draw_rings(img, cx, cy, 40, 900, t, range(1, 9), dur=0.75, alpha=0.36, width=2)
        dp = ease_out_back(seg(t, bt(0), bt(0) + 0.26)) if t >= bt(0) else 0.0
        trace_p = ease_in_out(seg(t, bt(1), bt(4)))
        draw_trace(img, box, trace_p)
        draw_dot(img, box, 0.35 + 0.65 * dp if dp > 0 else 0.0, 1.0 if dp > 0 else 0.0)
        # 顶部小标
        if t >= bt(2):
            p = ease_out(seg(t, bt(2), bt(2) + 0.4))
            draw_text(d, W / 2, 150, "LIVE TRACE", 24, MINT, bold=True, mono=True, anchor="c", alpha=p * 0.95)
        if t >= bt(5):
            draw_stagger(img, W / 2, 790, "AgentPulse", 144, t, bt(5), per=0.028, rise=38, bold=True)
        if t >= bt(6):
            p = ease_out(seg(t, bt(6), bt(6) + 0.35))
            draw_text(d, W / 2, 872, "本机所有 AI 编程 / 助理工具的运行状态", 38, TEXT2, anchor="c", alpha=p)
        if t > bt(8) - 0.22:
            kk = ease(seg(t, bt(8) - 0.22, bt(8)))
            img.paste(BG_DARK, (0, 0), Image.new("L", (W, H), int(235 * kk)))
        return
    # ---- B：提问 ----
    fade_out = 1 - ease(seg(t, bt(15), bt(16) - 0.02))
    d = ImageDraw.Draw(img)
    # 巨大的背景问号
    p0 = ease_out(seg(t, bt(9), bt(11)))
    if p0 > 0:
        draw_text(d, 1620, 800, "?", 660, (20, 23, 30), bold=True, anchor="c", alpha=p0)
    if t >= bt(9):
        p = ease_out(seg(t, bt(9), bt(9) + 0.35))
        draw_text(d, W / 2, 300, "REAL-TIME  ·  LOCAL  ·  READ-ONLY", 22, TEXT3, mono=True, anchor="c", alpha=p * fade_out)
    draw_stagger(img, W / 2, 516, "你的 AI 编程助手", 108, t, bt(8), per=0.032, rise=32, alpha=fade_out)
    draw_stagger(
        img, W / 2, 704, [("此刻在", TEXT), ("干什么？", MINT)], 148, t, bt(10), per=0.035, rise=38, alpha=fade_out
    )
    if t >= bt(12):
        p = ease_out(seg(t, bt(12), bt(12) + 0.4))
        d.line([(W / 2 - 110, 796), (W / 2 + 110, 796)], fill=tuple(int(c * p * fade_out) for c in MINT), width=2)
        draw_text(d, W / 2, 852, "实时监控 · 用量统计 · 悬浮窗", 32, TEXT2, anchor="c", alpha=p * fade_out)


# ------------------------------ 铺垫：平台胶囊墙 ------------------------------

PLATFORMS = [
    "Claude Code", "Codex CLI", "CodeBuddy", "MiniMax Code", "Gemini CLI", "Antigravity",
    "Cursor", "Windsurf", "Trae", "Zed", "豆包", "OpenCode", "Cline", "GitHub Copilot",
    "Factory Droid", "OpenClaw", "Aider", "Qwen Code", "Kimi CLI", "GLM CLI",
    "DeepSeek CLI", "Goose", "WorkBuddy", "Grok CLI", "Amp", "Crush", "Kilo Code",
    "Kiro", "Roo Code", "Continue", "Cody", "iFlow CLI", "其他 AI 工具",
]
NP = len(PLATFORMS)
_K16 = 48


def t16_build(k):
    return bt(16 + k // 4) + (k % 4) * (PERIOD / 4)


APPEAR = [t16_build(int(idx * _K16 / NP)) for idx in range(NP)]


def layout_pills(names, size=34, padx=36, gapx=22, gapy=22, maxw=1720, ph=72, y0=372):
    widths = [int(text_w(n, size, bold=True)) + padx * 2 for n in names]
    rows, cur, curw = [], [], 0
    for idx, w in enumerate(widths):
        if cur and curw + gapx + w > maxw:
            rows.append(cur)
            cur, curw = [], 0
        curw += (gapx if cur else 0) + w
        cur.append(idx)
    if cur:
        rows.append(cur)
    y = y0
    pos = {}
    for r in rows:
        rw = sum(widths[i] for i in r) + gapx * (len(r) - 1)
        x = (W - rw) / 2
        for i in r:
            pos[i] = (x, y, widths[i], ph)
            x += widths[i] + gapx
        y += ph + gapy
    return pos, y - gapy


PILL_POS, PILL_BOTTOM = layout_pills(PLATFORMS)


def scene_build(img, i, t):
    d = ImageDraw.Draw(img)
    # 计数
    n = sum(1 for x in APPEAR if t >= x - 1e-4)
    pa = ease_out(seg(t, bt(16), bt(16) + 0.3))
    if pa > 0:
        draw_text(d, W / 2, 150, "正在识别本机 AI 工具", 26, TEXT3, anchor="c", alpha=pa)
        num_w = text_w("33", 124, bold=True)
        lab = "个 AI 平台"
        lab_w = text_w(lab, 46, bold=True)
        gap = 24
        left = W / 2 - (num_w + gap + lab_w) / 2
        draw_text(d, left + num_w, 286, str(n), 124, MINT, bold=True, anchor="r", alpha=pa)
        draw_text(d, left + num_w + gap, 286, lab, 46, TEXT, bold=True, alpha=pa)

    # 胶囊墙（带横扫光带）
    phase = ((t - bt(16)) / (2 * PERIOD)) % 1.0
    sweep_x = -320 + phase * (W + 640)
    for idx, name in enumerate(PLATFORMS):
        if idx >= n:
            break
        age = t - APPEAR[idx]
        if age < 0:
            continue
        px, py, pw, ph = PILL_POS[idx]
        a = ease_out(clamp(age / 0.16))
        fresh = clamp(1 - age / 0.5)
        dy = (1 - a) * 16
        glow = math.exp(-(((px + pw / 2 - sweep_x) / 230.0) ** 2))
        fill = lerp_color((22, 62, 52), (15, 16, 22), fresh)
        outline = lerp_color(MINT, (42, 44, 56), fresh)
        fill = lerp_color(fill, (18, 52, 42), 0.65 * glow)
        outline = lerp_color(outline, MINT, 0.85 * glow)
        d.rounded_rectangle([px, py + dy, px + pw, py + ph + dy], radius=ph // 2, fill=fill, outline=outline, width=2)
        d.line([(px + 26, py + dy + 4), (px + pw - 26, py + dy + 4)],
               fill=lerp_color(fill, (190, 230, 220), 0.22 + 0.3 * glow), width=2)
        fs = int(round(34 * (1 + 0.08 * fresh)))
        col = lerp_color(MINT, (236, 236, 242), clamp(age / 30))
        draw_text(d, px + pw / 2, py + ph / 2 + dy + 12 + (1 - a) * 6, name, fs, col, bold=True, anchor="c")

    # 推近 + 抖动
    z = ease_in(seg(t, bt(28), bt(33)))
    if z > 0:
        s = 1 + 0.36 * z
        amp = 12 * z
        ox = math.sin(t * 91.0) * amp
        oy = math.cos(t * 73.0) * amp * 0.7
        img = zoom_img(img, s, ox, oy)

    # 16 分频闪
    if bt(30) <= t < bt(32):
        step = PERIOD / 4
        last = math.floor((t - bt(30)) / step)
        dt = t - (bt(30) + last * step)
        if 0 <= dt < 0.05:
            img = Image.blend(img, WHITE, 0.15 * (1 - dt / 0.05))

    # 骤停 + 两句结论
    if t >= bt(32):
        k = ease_out(clamp((t - bt(32)) / 0.10))
        img = Image.blend(img, BLACK, k)
        d = ImageDraw.Draw(img)
        p = ease_out(clamp((t - bt(32)) / 0.2))
        d.line([(W / 2 - 90, 330), (W / 2 + 90, 330)], fill=tuple(int(c * p) for c in MINT), width=4)
        draw_rich(d, W / 2, 470, parse_rich("散落的会话"), 112, True, anchor="c", alpha=p)
        draw_rich(d, W / 2, 620, parse_rich("看不见的 *token 账单*"), 112, True, anchor="c", alpha=p)
        draw_text(d, W / 2, 730, "33 个平台，各跑各的", 30, TEXT3, anchor="c", alpha=p * 0.95)
    return img


# ------------------------------ Drop 镜头表 ------------------------------

DROP_SHOTS = [
    None,
    dict(kind="full", asset="live-kpi.png", label="实时 · 指标卡", index="01",
         title="谁在跑，一眼看清",
         sub="活跃工具 · 运行中会话 · 运行中进程 · 历史会话 · 占用内存",
         callouts=[(".stat", 0, "活跃工具", 1.0), (".stat", 1, "运行中会话", 2.0), (".stat", 2, "运行中进程", 3.0)]),
    dict(kind="full", asset="live-tools.png", label="实时 · 工具识别", index="02",
         title="*33* 个平台，统一识别",
         sub="Claude Code · Codex CLI · Cursor · 豆包 · MiniMax Code · …",
         callouts=[(".tool-card", 0, "运行中", 1.0)]),
    dict(kind="split", asset="live-stream.png", label="实时 · 活动流", crop=(36, 506, 1224, 956),
         tag="LIVE · 活动流", title=["谁在跑", "跑什么", "跑到哪"],
         bullets=["会话与进程，统一成一条流", "状态变化即推送，不用刷新"],
         callouts=[(".activity", 0, "实时活动", 1.5)]),
    dict(kind="full", asset="live-stream.png", label="实时 · 详情", index="04",
         title="左边看流，右边看细节",
         sub="筛选 · 搜索 · 消息流 · 进程元信息",
         callouts=[(".panel-detail", 0, "详情面板", 1.0)]),
    dict(kind="full", asset="usage.png", label="用量 · 总览", index="05",
         title="用量：每一分 *token* 都有出处",
         sub="模型占比 · 每日趋势 · 活跃热力图 · 分维度明细",
         callouts=[]),
    dict(kind="band", asset="usage-donut.png", label="用量 · 占比与趋势", index="06", crop=(36, 96, 1873, 494),
         title="模型占比与每日趋势",
         sub="按模型拆开 token 构成，每天用量画成柱状图",
         callouts=[(".usage-donut-box", 0, "模型占比", 1.0), ("#usage-bars", 0, "每日趋势", 2.0)]),
    dict(kind="full", asset="usage-table.png", label="用量 · 分维度明细", index="07",
         title="分维度明细：调用 · 成本 · 延迟",
         sub="按 AI Agent 汇总的完整计费字段",
         callouts=[(".usage-table", 0, "明细表", 1.0)]),
    dict(kind="full", asset="usage-table-model.png", label="用量 · 模型维度", index="08",
         title="一键切换到模型维度",
         sub="同一个表格，换个角度看 token 花在哪",
         callouts=[(".usage-seg", 0, "AI Agent / 模型", 0.5)]),
    dict(kind="full", asset="usage-heat.png", label="用量 · 活跃热力图", index="09",
         title="近 *52* 周，每天烧了多少",
         sub="颜色越亮用量越大 · 点格子看当天明细",
         callouts=[("#usage-heatmap", 0, "点任意一格", 1.5)]),
    dict(kind="full", asset="usage-heat-day.png", label="用量 · 单日明细", index="10",
         title="点一天，看清那天",
         sub="当日 token 构成与按工具拆分，直接展开",
         callouts=[(".hm-side", 0, "当天明细", 1.0)]),
    dict(kind="full", asset="usage-cards.png", label="用量 · 分摊", index="11",
         title="按工具、按模型、按会话",
         sub="再往下：响应延迟与上下文占用",
         callouts=[]),
    dict(kind="band", asset="usage-latency.png", label="用量 · 延迟与上下文", index="12", crop=(36, 486, 1872, 956),
         title="响应延迟与上下文占用",
         sub="首字延迟分布 · 每个会话的上下文水位",
         callouts=[("#usage-latency", 0, "首字延迟", 1.0), ("#usage-context", 0, "上下文占用", 2.0)]),
    dict(kind="widget", asset="widget-mini.png", label="悬浮窗 · 迷你", w_scale=1.65,
         tag="WIDGET · 迷你", title=["常驻桌面", "随时一瞥"],
         bullets=["两行胶囊：并发 / 速率 / 资源 / 网速", "214 × 60，不占地方"]),
    dict(kind="widget", asset="widget.png", label="悬浮窗 · 普通", w_scale=0.95,
         tag="WIDGET · 普通", title=["一键展开", "全貌尽收"],
         bullets=["环形用量 · 运行列表", "Token 速率 · 费用 · 系统资源"]),
    dict(kind="widget", asset="widget-locked.png", label="悬浮窗 · 穿透", w_scale=0.95,
         tag="WIDGET · 穿透", title=["穿透模式", "不挡操作"],
         bullets=["锁定后鼠标直接穿过", "顶部常驻「穿透中」提示"]),
]

SHOT_STARTS = [bt(DROP + 4 * k) for k in range(16)]


def drop_bounds(k):
    return SHOT_STARTS[k], (SHOT_STARTS[k + 1] if k + 1 < 16 else bt(BREAK))


def drop_index(t):
    return max(0, min(15, bisect.bisect_right(SHOT_STARTS, t + 1e-6) - 1))


def scene_drop_open(img, i, t, t0, t1):
    """Drop 第一拍：巨字砸下；第二拍起看板滑入。"""
    tb34 = bt(DROP + 1)
    if t < tb34:
        d = ImageDraw.Draw(img)
        u = seg(t, t0, t0 + 0.24)
        size = int(round(lerp(430, 300, ease_out(u))))
        parts = parse_rich("看清*全部*")
        lw = int(lerp(300, 1400, ease_out(u)))
        a = 1 - 0.3 * u
        d.line([(W / 2 - lw, 330), (W / 2 + lw, 330)], fill=tuple(int(c * a * 0.9) for c in MINT), width=4)
        d.line([(W / 2 - lw, 860), (W / 2 + lw, 860)], fill=tuple(int(c * a * 0.45) for c in TEXT3), width=2)
        draw_rich(d, W / 2, 600, parts, size, True, anchor="c", alpha=ease_out(clamp(u * 2.4)))
        p2 = ease_out(seg(t, t0 + 0.1, t0 + 0.42))
        draw_text(d, W / 2, 760, "实时 · 用量 · 悬浮窗，一个应用", 36, TEXT2, anchor="c", alpha=p2)
        return
    pe = ease_out(seg(t, tb34, tb34 + 0.34))
    pl = beat_decay(t)
    scale = lerp(1.16, 1.0, pe) * (1 + 0.008 * pl) * (1 + 0.012 * ease(seg(t, tb34, t1)))
    sh = 1 - ease_out(seg(t, tb34, tb34 + 0.32))
    ox = math.sin((t - tb34) * 118) * 10 * sh
    oy = math.cos((t - tb34) * 96) * 7 * sh
    ay, ax, rz = math.radians(-10.0), math.radians(3.5), math.radians(-1.3)
    dw, dh = fit_persp(1920, 1040, FULL_BOX, ay, ax, rz)
    dw *= scale
    dh *= scale
    layer = panel_layer("live.png", FULL_CROP, dw, dh, 18, rim=RIM, sheen=0.035, fade_bottom=70)
    bx = (FULL_BOX[0] + FULL_BOX[2]) / 2 + ox
    by = (FULL_BOX[1] + FULL_BOX[3]) / 2 + oy
    draw_persp(img, layer, bx, by, ay, ax, rz, alpha=pe, halo=0.6)
    draw_title(img, t, tb34, "一个看板，看清全部", "本机所有 AI 编程 / 助理工具的运行状态")


def render_card_shot(img, i, t, t0, t1, shot, idx):
    kind = shot["kind"]
    local = t - t0
    pe = ease_out(seg(local, 0, 0.30))
    pl = beat_decay(t)
    push = ease(seg(local, 0, t1 - t0))
    whip = 1 - ease_out(seg(local, 0, 0.20))
    direction = 1 if idx % 2 == 0 else -1
    sh = 1 - ease_out(seg(local, 0, 0.30))
    ox = direction * 420 * whip + math.sin(local * 120 + idx) * 7 * sh
    oy = math.cos(local * 98 + idx) * 4 * sh
    signal = lerp(1.045, 1.0, pe) * (1 + 0.011 * pl) * (1 + 0.014 * push)

    if kind == "widget":
        draw_split_text(img, t, t0, shot)
        name = shot["asset"]
        aw, ah = asset(name).size
        ws = shot["w_scale"] * signal
        dw, dh = aw * ws, ah * ws
        bx0, by0, bx1, by1 = (700, 150, 1856, 986)
        cx, cy = (bx0 + bx1) / 2 + ox, (by0 + by1) / 2 + oy
        sgn = -1.0 if idx % 2 == 0 else 1.0
        ay, ax, rz = math.radians(9.0 * sgn), math.radians(3.2), math.radians(1.3 * sgn)
        layer = panel_layer(name, (0, 0, aw, ah), dw, dh, radius=20)
        draw_persp(img, layer, cx, cy, ay, ax, rz, alpha=pe, shadow=0.62, halo=0.42 + 0.25 * pl)
        return

    crop = shot.get("crop") or FULL_CROP
    cw, ch = crop[2] - crop[0], crop[3] - crop[1]
    if kind == "full":
        box = FULL_BOX
        draw_title(img, t, t0, shot["title"], shot.get("sub"))
    elif kind == "band":
        box = BAND_BOX
        draw_title(img, t, t0, shot["title"], shot.get("sub"))
    else:
        box = SPLIT_BOX
        bottom = draw_split_text(img, t, t0, shot)

    # 大倾角：左右交替方向，让 16 个镜头有来回摇摆的节奏；数据密集的横带倾斜收一点保证可读
    sgn = -1.0 if idx % 2 == 0 else 1.0
    k_ang = {"full": 1.0, "split": 0.95, "band": 0.4}.get(kind, 1.0)
    ay = math.radians(10.5 * sgn * k_ang)
    ax = math.radians(4.0 * (0.55 if kind == "band" else 1.0))
    rz = math.radians(1.4 * sgn * (0.4 if kind == "band" else 1.0))
    dw0, dh0 = fit_persp(cw, ch, box, ay, ax, rz)
    dw, dh = dw0 * signal, dh0 * signal
    fade = 132 if kind in ("full", "band") else 0
    layer = panel_layer(shot["asset"], crop, dw, dh, 18, rim=RIM, sheen=0.035, fade_bottom=fade)
    cx = (box[0] + box[2]) / 2 + ox
    cy = (box[1] + box[3]) / 2 + oy
    info = draw_persp(img, layer, cx, cy, ay, ax, rz, alpha=pe, halo=0.50 + 0.28 * pl)

    # 标注（括角 + 编号）；标签显示在右上角 / 左栏下方
    callouts = shot.get("callouts") or []
    mfile = shot["asset"].rsplit(".", 1)[0]
    if kind == "split" and callouts:
        tags = [(lab, boff) for (_sel, _mi, lab, boff) in callouts]
        draw_tags_col(img, t, t0, tags, SPLIT_X, bottom + 30)
    for j, (sel, midx, label, boff) in enumerate(callouts):
        if kind == "band":
            break  # 横带镜头只留右上角标签，括角太碎
        tt = t0 + boff * PERIOD
        if t < tt or info is None:
            continue
        o = metric_rect(mfile, sel, midx)
        if not o:
            continue
        pad = 10  # 括角画在元素外侧，不压住界面文字
        rect = proj_rect(info, crop, o["x"] - pad, o["y"] - pad, o["x"] + o["w"] + pad, o["y"] + o["h"] + pad)
        draw_bracket(img, rect, seg(t, tt, tt + 0.28))

    if kind in ("full", "band"):
        if callouts:
            tags = [(lab, boff) for (_sel, _mi, lab, boff) in callouts]
            draw_tag_row(img, t, t0, tags)
        else:
            p = ease_out(seg(t, t0 + 0.1, t0 + 0.4))
            d = ImageDraw.Draw(img)
            draw_text(d, 1848, 130, f"{shot.get('index', '00')} / 16", 22, TEXT3, mono=True, anchor="r", alpha=p)


# ------------------------------ 收束 ------------------------------


def scene_outro(img, i, t):
    # ---- 阶段 1：品牌锁定 97–105 ----
    if t < bt(105):
        out = 1 - ease(seg(t, bt(105) - 0.35, bt(105)))
        d = ImageDraw.Draw(img)
        box = (W / 2 - 190, 220, 380)
        k = box[2] / 256
        cx, cy = box[0] + DOT[0] * k, box[1] + DOT[1] * k
        # 示波器基线，呼应片头
        d.line([(0, cy), (W, cy)], fill=(30, 33, 42), width=2)
        for gx in range(0, W, 96):
            d.line([(gx, cy - 8), (gx, cy + 8)], fill=(34, 37, 48), width=1)
        draw_rings(img, cx, cy, 40, 820, t, range(97, 106), dur=0.75, alpha=0.34 * out, width=2)
        trace_p = ease_in_out(seg(t, bt(97), bt(98) + 0.30))
        dp = ease_out_back(seg(t, bt(98), bt(98) + 0.26))
        draw_trace(img, box, trace_p, alpha=out)
        draw_dot(img, box, 0.4 + 0.6 * dp, out if t >= bt(98) else 0.0)
        if t >= bt(98) + 0.20:
            draw_stagger(img, W / 2, 724, "AgentPulse", 128, t, bt(98) + 0.20, per=0.028, rise=34, alpha=out)
        if t >= bt(99) + 0.10:
            p = ease_out(seg(t, bt(99) + 0.10, bt(99) + 0.50))
            draw_text(d, W / 2, 804, "本机所有 AI 编程 / 助理工具的运行状态", 36, TEXT2, anchor="c", alpha=p * out)
        if t >= bt(100):
            p = ease_out(seg(t, bt(100), bt(100) + 0.5))
            draw_text(d, W / 2, 884, "LIVE TRACE  ·  127 BPM  ·  33 PLATFORMS", 22, TEXT3, mono=True,
                      anchor="c", alpha=p * out * 0.9)
        return img

    # ---- 阶段 2：三条原则 105–113 ----
    if t < bt(113):
        out = 1 - ease(seg(t, bt(113) - 0.32, bt(113)))
        d = ImageDraw.Draw(img)
        hp = ease_out(seg(t, bt(105), bt(105) + 0.3))
        if hp > 0:
            d.rectangle([140, 74, 145, 146], fill=tuple(int(c * hp * out) for c in MINT))
            draw_text(d, 164, 138, "三条原则", 62, TEXT, bold=True, alpha=hp * out)
        rows = [
            ("01", "零依赖", "服务端只用 Node 内置模块，装完即用", 105),
            ("02", "全程只读", "只读日志与会话，不写你的项目", 106),
            ("03", "数据不出本机", "默认只监听 127.0.0.1，不采集凭据", 107),
        ]
        bases = [388, 572, 756]
        # 右侧巨大虚影编号，随最新登场的一条切换
        latest = None
        for num, _t, _s, b in rows:
            if t >= bt(b):
                latest = num
        if latest:
            draw_text(d, 1800, 800, latest, 540, (17, 20, 27), bold=True, mono=True, anchor="r", alpha=out)
        pulse = beat_decay(t)
        for (num, title, sub, b), yb in zip(rows, bases):
            p = ease_out(seg(t, bt(b), bt(b) + 0.3))
            if p <= 0:
                continue
            dy = (1 - p) * 28
            a = p * out
            ly = yb - 92
            d.line([(140, ly), (140 + int(1640 * p), ly)], fill=tuple(int(c * a) for c in (40, 43, 56)), width=2)
            draw_text(d, 672, yb + dy, num, 40, MINT, mono=True, anchor="r", alpha=a)
            d.line([(700, yb - 66 + dy), (700, yb + 16 + dy)], fill=tuple(int(c * a * 0.9) for c in MINT),
                   width=3 + int(2 * pulse))
            draw_rich(d, 728, yb + dy, parse_rich(title), 96, True, alpha=a)
            draw_text(d, 732, yb + 58 + dy, sub, 30, TEXT2, alpha=a * 0.95)
        return img

    # ---- 阶段 3：三处都在 113–121 ----
    if t < bt(121):
        out = 1 - ease(seg(t, bt(121) - 0.30, bt(121)))
        d = ImageDraw.Draw(img)
        p = ease_out(seg(t, bt(113), bt(113) + 0.32))
        draw_rich(d, W / 2, 232, parse_rich("一个应用，*三处*都在"), 74, True, anchor="c", alpha=p * out)
        thumbs = [
            ("live.png", "实时看板", False),
            ("usage.png", "用量看板", False),
            ("widget.png", "桌面悬浮窗", True),
        ]
        tw, th = 500, 271
        gap = 40
        x0 = (W - (3 * tw + 2 * gap)) / 2
        ty = 322
        for j, (name, label, is_widget) in enumerate(thumbs):
            t_j = bt(113) + 0.09 * j
            p = ease_out(seg(t, t_j, t_j + 0.32))
            if p <= 0:
                continue
            dx = x0 + j * (tw + gap)
            dy = ty + (1 - p) * 34 + (0 if j % 2 == 0 else 16)
            a = p * out
            ay, ax = math.radians(-9.0 if j % 2 == 0 else 9.0), math.radians(3.2)
            rz = math.radians(-1.4 if j % 2 == 0 else 1.4)
            cxp, cyp = dx + tw / 2, dy + th / 2
            if is_widget:
                plate = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
                pd = ImageDraw.Draw(plate)
                pd.rounded_rectangle([0, 0, tw - 1, th - 1], radius=18, fill=(13, 14, 18, 255), outline=RIM, width=2)
                draw_persp(img, plate, cxp, cyp, ay, ax, rz, alpha=a, shadow=0.55, halo=0.3)
                aw, ah = asset(name).size
                hh = (th - 46) * (0.94 + 0.06 * p)
                ww = aw * hh / ah
                layer = panel_layer(name, (0, 0, aw, ah), ww, hh)
                draw_persp(img, layer, cxp, cyp, ay, ax, rz, alpha=a, shadow=0.2)
            else:
                dw, dh = tw * (0.9 + 0.1 * p), th * (0.9 + 0.1 * p)
                layer = panel_layer(name, FULL_CROP, dw, dh, 14, rim=RIM)
                draw_persp(img, layer, cxp, cyp, ay, ax, rz, alpha=a, shadow=0.55, halo=0.35)
            pl = ease_out(seg(t, t_j + 0.22, t_j + 0.52))
            if pl > 0:
                draw_text(d, dx + tw / 2, dy + th + 56 + (1 - pl) * 10, label, 34, TEXT, bold=True, anchor="c", alpha=pl * out)
        if t >= bt(119):
            p = ease_out(seg(t, bt(119), bt(119) + 0.32))
            a = p * out
            draw_text(d, W / 2, 792, "github.com/jiahaowu-git/AgentPulse", 42, MINT, bold=True, anchor="c", alpha=a)
            p2 = ease_out(seg(t, bt(119) + 0.15, bt(119) + 0.5))
            draw_text(d, W / 2, 844, "MIT License · 开源", 24, TEXT3, anchor="c", alpha=p2 * out)
        return img

    # ---- 阶段 4：终幕 121–126 ----
    box = (W / 2 - 150, 250, 300)
    k = box[2] / 256
    cx, cy = box[0] + DOT[0] * k, box[1] + DOT[1] * k
    pulse = beat_decay(t, 0.26)
    d = ImageDraw.Draw(img)
    d.line([(0, cy), (W, cy)], fill=(28, 31, 40), width=2)
    for gx in range(0, W, 96):
        d.line([(gx, cy - 8), (gx, cy + 8)], fill=(32, 35, 46), width=1)
    draw_rings(img, cx, cy, 30, 760, t, range(121, 127), dur=0.75, alpha=0.34, width=2)
    draw_trace(img, box, 1.0)
    draw_dot(img, box, 1.0 + 0.22 * pulse)
    p = ease_out(seg(t, bt(121), bt(121) + 0.36))
    if p > 0:
        draw_text(d, W / 2, 720 + (1 - p) * 20, "AgentPulse", 112, TEXT, bold=True, anchor="c", alpha=p)
        d.rectangle([W / 2 - int(70 * p), 756, W / 2 + int(70 * p), 761], fill=tuple(int(c * p) for c in MINT))
        draw_text(d, W / 2, 812, "本机所有 AI 编程 / 助理工具的运行状态", 34, TEXT2, anchor="c", alpha=p * 0.95)
    if t > 59.25:
        kf = ease(seg(t, 59.25, 59.98))
        img = Image.blend(img, BLACK, kf)
    return img


# ------------------------------ 帧调度 ------------------------------


def render_frame(i):
    t = i / FPS
    if t < bt(0):
        return BLACK.copy()

    in_build = bt(16) <= t < bt(DROP)
    in_drop = bt(DROP) <= t < bt(BREAK)
    label = ""
    k = -1

    if t < bt(16):
        img = BG_DARK.copy()
        scene_intro(img, i, t)
    elif t < bt(DROP):
        img = dof_bg("live.png", 0.40)
        img = scene_build(img, i, t)
    elif t < bt(BREAK):
        k = drop_index(t)
        t0, t1 = drop_bounds(k)
        shot = DROP_SHOTS[k]
        label = shot["label"] if shot else "总览"
        bg_asset = shot["asset"] if (shot and shot["kind"] != "widget") else "live.png"
        img = dof_bg(bg_asset, 0.75)
        if k == 0:
            scene_drop_open(img, i, t, t0, t1)
        else:
            render_card_shot(img, i, t, t0, t1, shot, k)
    else:
        img = dof_bg("live.png", 0.50)
        img = scene_outro(img, i, t)

    if bt(4) <= t < bt(BREAK):
        slide = ease_out(seg(t, bt(4), bt(4) + 0.30))
        draw_hud(img, i, t, label, slide)

    if in_drop:
        t0, _t1 = drop_bounds(k)
        dt = t - t0
        if dt < 0.066:
            img = chroma(img, 9 if k == 0 else 5)
        if k == 0:
            if dt < 0.20:
                img = Image.blend(img, WHITE, 0.92 * (1 - dt / 0.20) ** 1.8)
        elif dt < 0.066:
            img = Image.blend(img, WHITE, 0.26 * (1 - dt / 0.066) ** 1.5)

    return img


# ------------------------------ 输出 ------------------------------


def _save(img, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path)
    print(f"  {path.name}")


def main():
    PREVIEW.mkdir(parents=True, exist_ok=True)

    if "--sheet" in sys.argv:
        times = [round(k * 2.0 + 1.0, 2) for k in range(30)]
        cols, tw, th = 5, 384, 216
        sheet = Image.new("RGB", (cols * tw, ((len(times) + cols - 1) // cols) * th), (20, 20, 20))
        d = ImageDraw.Draw(sheet)
        for n, t in enumerate(times):
            im = render_frame(int(t * FPS)).resize((tw - 2, th - 2), Image.Resampling.LANCZOS)
            x, y = (n % cols) * tw, (n // cols) * th
            sheet.paste(im, (x + 1, y + 1))
            d.text((x + 6, y + 4), f"{t:.1f}s", font=font(F_MONO, 16), fill=(255, 220, 90))
        _save(sheet, PREVIEW / "_sheet.png")
        return

    arg = next((a for a in sys.argv if a.startswith("--at=")), None)
    if arg:
        for s in arg[5:].split(","):
            t = float(s)
            _save(render_frame(int(round(t * FPS))), PREVIEW / f"at_{t:06.2f}.png")
        return

    if "--preview" in sys.argv:
        pts = [
            ("intro_a0", 1.2), ("intro_a1", 3.0), ("intro_b0", 4.8), ("intro_b1", 6.6),
            ("build_0", 8.8), ("build_1", 11.4), ("build_2", 13.6), ("build_3", 15.05),
            ("gap", 15.68),
        ]
        for k in range(16):
            t0, t1 = drop_bounds(k)
            pts.append((f"drop{k:02d}", t0 + (t1 - t0) * 0.80))
        pts += [
            ("outro_a", 48.6), ("outro_a2", 49.4), ("outro_b", 52.2), ("outro_b2", 53.3),
            ("outro_c", 56.4), ("outro_c2", 57.2), ("outro_d", 58.9),
        ]
        for name, t in pts:
            _save(render_frame(int(round(t * FPS))), PREVIEW / f"{name}.png")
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
