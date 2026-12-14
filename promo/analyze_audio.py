"""
分析宣传片配乐：节拍、速度、能量包络。

输出 promo/audio-map.json，供渲染脚本按鼓点卡镜头。
纯 numpy 实现（没有 scipy），解码走 ffmpeg 管道。
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

SR = 22050          # 分析用采样率
N = 1024            # STFT 窗长
H = 256             # 帧移
HOP_S = H / SR      # 每帧秒数

src = Path(sys.argv[1])
out = Path(sys.argv[2])

# ---- 解码成单声道 float32 ----
raw = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", str(src), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
    capture_output=True,
    check=True,
).stdout
x = np.frombuffer(raw, dtype=np.float32)
duration = len(x) / SR

# ---- STFT ----
frames = 1 + (len(x) - N) // H
idx = np.arange(N)[None, :] + H * np.arange(frames)[:, None]
win = np.hanning(N)
S = np.abs(np.fft.rfft(x[idx] * win, axis=1))
freqs = np.fft.rfftfreq(N, 1 / SR)

# ---- 起音强度（谱通量）----
logS = np.log1p(1000 * S)
flux = np.maximum(0, np.diff(logS, axis=0)).sum(axis=1)
flux = np.concatenate([[0.0], flux])
flux = flux - flux.mean()
flux = flux / (flux.std() + 1e-9)

# ---- 速度估计：自相关 ----
ac = np.correlate(flux, flux, mode="full")[len(flux) - 1:]
lo_lag = int(round(60 / 200 / HOP_S))
hi_lag = int(round(60 / 60 / HOP_S))
cands = np.arange(lo_lag, hi_lag + 1)
# 偏好 100-140 BPM 这段常见区间，避免倍频/半频误判
weights = 1.0 - 0.35 * np.abs(np.log2((60 / (cands * HOP_S)) / 120.0))
best = int(cands[np.argmax(ac[cands] * weights)])
bpm = 60.0 / (best * HOP_S)

# ---- 节拍跟踪（Ellis 动态规划）----
period = float(best)
alpha = 120.0
cum = np.zeros(len(flux))
back = -np.ones(len(flux), dtype=int)
for i in range(len(flux)):
    lo = max(0, i - int(2 * period))
    hi = i - int(period / 2)
    if hi <= lo:
        cum[i] = flux[i]
        continue
    prev = np.arange(lo, hi + 1)
    pen = alpha * (np.log((i - prev) / period) ** 2)
    score = cum[prev] - pen
    j = int(prev[np.argmax(score)])
    cum[i] = flux[i] + score.max()
    back[i] = j

tail = len(flux) - int(period)
end = tail + int(np.argmax(cum[tail:]))
beats = []
i = end
while i >= 0:
    beats.append(i)
    i = back[i]
beats = np.array(beats[::-1])
beat_times = (beats * HOP_S).tolist()

# ---- 频段能量包络（给画面强度用）----
def band_env(f_lo, f_hi):
    m = (freqs >= f_lo) & (freqs < f_hi)
    if not m.any():
        return np.zeros(len(S))
    e = S[:, m].sum(axis=1)
    e = e / (e.max() + 1e-9)
    return e

low = band_env(20, 150)      # 底鼓 / 贝斯
mid = band_env(150, 2500)    # 主体
high = band_env(2500, 11000)  # 镲 / 空气感

# 重采样到 30fps 供渲染脚本直接用
FPS = 30
n_out = int(duration * FPS)
t_out = np.arange(n_out) / FPS
t_src = np.arange(len(flux)) * HOP_S

def resample(e):
    return np.interp(t_out, t_src, e).tolist()

rms = np.sqrt(np.mean(x[idx] ** 2, axis=1))
rms = rms / (rms.max() + 1e-9)

result = {
    "source": str(src.name),
    "source_path": str(src),
    "duration": round(duration, 3),
    "bpm": round(bpm, 2),
    "beat_period_s": round(60.0 / bpm, 4),
    "beat_count": len(beat_times),
    "beats": [round(t, 4) for t in beat_times],
    "fps": FPS,
    "env_low": [round(v, 4) for v in resample(low)],
    "env_mid": [round(v, 4) for v in resample(mid)],
    "env_high": [round(v, 4) for v in resample(high)],
    "env_rms": [round(v, 4) for v in resample(rms)],
}

out.write_text(json.dumps(result), encoding="utf-8")

# ---- 给人看的摘要 ----
print(f"时长      {duration:.2f}s")
print(f"速度      {bpm:.1f} BPM  (拍长 {60/bpm:.3f}s)")
print(f"节拍数    {len(beat_times)}")
print(f"前 16 拍  {[round(t,2) for t in beat_times[:16]]}")
if len(beat_times) > 16:
    print(f"末 4 拍   {[round(t,2) for t in beat_times[-4:]]}")
# 能量分段：找安静段与高潮段
seg = int(len(rms) / 12)
print("能量分段  " + " ".join(
    f"{rms[i*seg:(i+1)*seg].mean():.2f}" for i in range(12)
))
