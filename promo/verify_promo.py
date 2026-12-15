"""
成片验收：时长 / 流信息 / 切点是否踩在拍点上 / 安静段是否无闪帧。

用法：python verify_promo.py [mp4]
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).parent
MP4 = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "AgentPulse-promo.mp4"
BM = json.loads((ROOT / "beat-map.json").read_text(encoding="utf-8"))
BEATS = BM["beats"]
DROP = BM["sections"]["drop_beat"]
BREAK = BM["sections"]["break_beat"]
FPS = 30


def grab(t0, dur, w=480, h=270):
    cmd = [
        "ffmpeg", "-v", "error", "-ss", f"{t0:.4f}", "-i", str(MP4), "-t", f"{dur:.4f}",
        "-vf", f"scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    n = len(raw) // (w * h * 3)
    return np.frombuffer(raw[: n * w * h * 3], dtype=np.uint8).reshape(n, h, w, 3).astype(np.int16)


def main():
    info = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "format=duration,size:stream=codec_name,codec_type,width,height,r_frame_rate,nb_frames",
         "-of", "json", str(MP4)],
        capture_output=True, text=True, check=True,
    ).stdout
    meta = json.loads(info)
    print("format:", meta["format"])
    for s in meta["streams"]:
        print("stream:", s)

    # 切点表：Drop 16 个镜头的起点拍 + break 起点
    cut_beats = [DROP] + [DROP + 4 * k for k in range(1, 16)] + [BREAK]
    print("\ncut beat   beat_time   nearest_frame   offset_ms   frame_diff")
    worst = 0.0
    for b in cut_beats:
        T = BEATS[b] if b < len(BEATS) else BEATS[-1]
        t0 = max(0.0, T - 0.20)
        frames = grab(t0, 0.42)
        diffs = np.abs(np.diff(frames, axis=0)).mean(axis=(1, 2, 3))
        idx = int(np.argmax(diffs)) + 1  # 第 idx 帧与前一帧差异最大
        cut_t = t0 + idx / FPS
        off = (cut_t - T) * 1000
        worst = max(worst, abs(off))
        print(f"{b:3d}      {T:8.3f}    {idx:3d}            {off:+6.1f}      {diffs[idx-1]:6.2f}")
    print(f"\nworst |offset| = {worst:.1f} ms")

    # 安静段（outro 开始）里的全片亮度检查：不应有闪白
    seg = grab(BEATS[BREAK] + 0.2, 6.0)
    luma = seg.mean(axis=(1, 2, 3))
    print(f"outro luma mean={luma.mean():.1f} max={luma.max():.1f}")


if __name__ == "__main__":
    main()
