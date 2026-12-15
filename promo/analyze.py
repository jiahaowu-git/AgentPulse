"""
AgentPulse 宣传片音频分析（最终版）。

输出：
  beat-map.json      拍点（10ms 精度动态规划跟踪）、段落边界、每拍力度
  audio-frames.npz   30fps 低/中/高频包络、rms、起音强度、48 段频谱（给可视化用）

用法：python analyze.py
"""
import json
import subprocess
from pathlib import Path

import numpy as np

ROOT = Path(__file__).parent
AM = json.loads((ROOT / "audio-map.json").read_text(encoding="utf-8"))
SRC = Path(AM["source_path"])

SR, HOP, NFFT = 22050, 220, 2048
FPS = 30


def moving_mean(a, w):
    c = np.concatenate([[0.0], np.cumsum(a)])
    half = w // 2
    i = np.arange(len(a))
    lo = np.maximum(0, i - half)
    hi = np.minimum(len(a), i + half + 1)
    return (c[hi] - c[lo]) / (hi - lo)


def main():
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(SRC), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
        capture_output=True, check=True,
    ).stdout
    x = np.frombuffer(raw, dtype="<f4").astype(np.float64)
    dur = len(x) / SR
    fps10 = SR / HOP
    nf = 1 + (len(x) - NFFT) // HOP
    idx = np.arange(NFFT)[None, :] + HOP * np.arange(nf)[:, None]
    win = np.hanning(NFFT)
    S = np.abs(np.fft.rfft(x[idx] * win, axis=1))
    P = S ** 2
    freqs = np.fft.rfftfreq(NFFT, 1 / SR)
    t10 = np.arange(nf) / fps10 + NFFT / 2 / SR
    dur = len(x) / SR

    # ---- 起音包络（10ms）----
    logS = np.log1p(50 * S)
    flux = np.concatenate([[0.0], np.maximum(0, np.diff(logS, axis=0)).sum(axis=1)])
    ob = flux / (moving_mean(flux, int(fps10 * 0.8)) + 1e-6)
    ob = np.maximum(0, ob - 0.35)
    ob = np.clip(ob / (np.percentile(ob, 99) + 1e-9), 0, 2)

    # ---- 速度（自相关，118-134 BPM）----
    a = ob - ob.mean()
    ac = np.correlate(a, a, "full")[len(a) - 1:]
    lo = int(fps10 * 60 / 134)
    hi = int(fps10 * 60 / 118)
    lag = lo + int(np.argmax(ac[lo:hi + 1]))
    y0, y1, y2 = ac[lag - 1], ac[lag], ac[lag + 1]
    delta = 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2)
    period = (lag + delta) / fps10
    bpm = 60.0 / period

    # ---- Ellis 动态规划拍点跟踪 ----
    period_f = period * fps10
    alpha = 220.0
    N = len(ob)
    cum = np.zeros(N)
    back = -np.ones(N, dtype=int)
    lo_off = int(round(0.55 * period_f))
    hi_off = int(round(1.45 * period_f))
    for i in range(N):
        j1 = i - lo_off
        if j1 < 0:
            cum[i] = ob[i]
            continue
        j0 = max(0, i - hi_off)
        prev = np.arange(j0, j1 + 1)
        d = (i - prev) / period_f
        pen = alpha * np.log(np.maximum(d, 1e-3)) ** 2
        sc = cum[prev] - pen + ob[i]
        k = int(np.argmax(sc))
        cum[i] = sc[k]
        back[i] = int(prev[k])
    tail = N - int(period_f)
    end = tail + int(np.argmax(cum[tail:]))
    beats = []
    i = end
    while i >= 0:
        beats.append(i)
        i = back[i]
    beats = beats[::-1]
    rad = int(0.035 * fps10)
    fixed = []
    for b in beats:
        w = ob[max(0, b - rad): min(N, b + rad + 1)]
        fixed.append(max(0, b - rad) + int(np.argmax(w)))
    beat_t = np.array(fixed) / fps10 + NFFT / 2 / SR
    keep = [beat_t[0]]
    for v in beat_t[1:]:
        if v - keep[-1] > 0.3:
            keep.append(v)
    beat_t = np.array(keep)

    # ---- 30fps 包络 ----
    n30 = int(round(dur * FPS))
    t30 = np.arange(n30) / FPS

    def to30(e):
        return np.interp(t30, t10, e)

    def band_pw(lo_f, hi_f):
        m = (freqs >= lo_f) & (freqs < hi_f)
        e = np.sqrt(P[:, m].sum(axis=1))
        return e / (np.percentile(e, 99.5) + 1e-9)

    low30 = np.clip(to30(band_pw(20, 150)), 0, 1.4)
    mid30 = np.clip(to30(band_pw(150, 2500)), 0, 1.4)
    high30 = np.clip(to30(band_pw(2500, 11000)), 0, 1.4)
    rms10 = np.sqrt((x[idx] ** 2).mean(axis=1))
    rms10 = rms10 / (np.percentile(rms10, 99.5) + 1e-9)
    rms30 = np.clip(to30(rms10), 0, 1.4)
    onset30 = np.clip(to30(ob), 0, 2)

    # ---- 48 段频谱（对数分频，滑动压缩 + 快起慢落）----
    edges = np.geomspace(40, 11000, 49)
    spec = np.zeros((nf, 48))
    for b in range(48):
        m = (freqs >= edges[b]) & (freqs < edges[b + 1])
        if not m.any():
            continue
        e = 10 * np.log10(P[:, m].mean(axis=1) + 1e-10)
        lo_db, hi_db = np.percentile(e, 20), np.percentile(e, 99.5)
        spec[:, b] = np.clip((e - lo_db) / (hi_db - lo_db + 1e-9), 0, 1)
    # 时间平滑：快起慢落
    sm = np.zeros_like(spec)
    cur = np.zeros(48)
    for i in range(nf):
        cur = np.maximum(spec[i], cur * 0.86)
        sm[i] = cur
    spec30 = np.zeros((n30, 48))
    for b in range(48):
        spec30[:, b] = np.interp(t30, t10, sm[:, b])

    # ---- 段落与拍力度 ----
    rms_s = to30(np.convolve(rms10, np.ones(int(fps10 * 0.5)) / int(fps10 * 0.5), "same"))
    # 找最大的一次能量抬升作为 drop（逐拍比较前 4 拍均值）
    nbeat = len(beat_t)
    rise = []
    for i in range(nbeat):
        a0 = beat_t[i]
        prev = rms_s[max(0, int((a0 - 1.9) * FPS)): int(a0 * FPS)]
        nxt = rms_s[int(a0 * FPS): min(n30, int((a0 + 1.0) * FPS))]
        rise.append((nxt.mean() if len(nxt) else 0) - (prev.mean() if len(prev) else 0))
    drop_i = int(np.argmax(rise))
    drop_avg = rms_s[int(beat_t[drop_i] * FPS): int((beat_t[drop_i] + 8) * FPS)].mean()
    break_i = None
    for i in range(drop_i + 16, nbeat - 4):
        seg = rms_s[int(beat_t[i] * FPS): int((beat_t[i] + 2) * FPS)]
        if seg.mean() < 0.62 * drop_avg:
            break_i = i
            break
    # 每拍力度：该拍后 90ms 的低频能量
    kweight = []
    for i in range(nbeat):
        j = int(beat_t[i] * FPS)
        v = low30[j: j + 3].max() if j < n30 else 0
        kweight.append(round(float(np.clip((v - 0.12) / 0.78, 0.05, 1.0)), 3))

    beat_map = {
        "duration": round(dur, 4),
        "fps": FPS,
        "frames": n30,
        "bpm": round(float(bpm), 3),
        "beat_period": round(float(np.median(np.diff(beat_t))), 5),
        "n_beats": nbeat,
        "beats": [round(float(v), 4) for v in beat_t],
        "beat_weight": kweight,
        "sections": {"drop_beat": drop_i, "break_beat": break_i},
        "source": AM["source"],
    }
    (ROOT / "beat-map.json").write_text(json.dumps(beat_map, ensure_ascii=False, indent=1), encoding="utf-8")
    np.savez_compressed(
        ROOT / "audio-frames.npz",
        low=low30.astype("f4"), mid=mid30.astype("f4"), high=high30.astype("f4"),
        rms=rms30.astype("f4"), onset=onset30.astype("f4"), spec=spec30.astype("f4"),
    )

    print(f"duration={dur:.3f}s bpm={bpm:.2f} period={np.median(np.diff(beat_t)):.4f}s beats={nbeat}")
    print(f"drop beat={drop_i} @ {beat_t[drop_i]:.3f}s; break beat={break_i} @ {beat_t[break_i] if break_i else -1:.3f}s")
    print("beats[0:8] ", " ".join(f"{v:.2f}" for v in beat_t[:8]))
    print("beats[30:40]", " ".join(f"{v:.2f}" for v in beat_t[30:40]))
    print("beats[94:102]", " ".join(f"{v:.2f}" for v in beat_t[94:102]))
    print("beats[-6:]", " ".join(f"{v:.2f}" for v in beat_t[-6:]))
    print("weights 28-40:", kweight[28:41])
    print("weights 95-104:", kweight[95:105])


if __name__ == "__main__":
    main()
