"""
用连通器（connector__matrix__describe_images）给渲染帧做“视觉复核”。
本机模型看不了图片，所以上传若干帧到临时 URL，让视觉模型描述版面、检查缺陷。

用法：
  python qa_describe.py <prompt> <img1> [img2 ...]
第一行是总提示词；每张图会以文件名标注。
"""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

MCODE = shutil.which("mcode-tools.cmd") or shutil.which("mcode-tools") or "mcode-tools"


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    return p.returncode, p.stdout, p.stderr


def upload(path):
    code, out, err = run([MCODE, "upload_temp_url", str(path)])
    if code != 0:
        raise RuntimeError(f"upload failed: {err[:300]}")
    j = json.loads(out[out.index("{"):])
    return j["temp_url"]


def main():
    prompt = sys.argv[1]
    paths = [Path(p) for p in sys.argv[2:]]
    infos = []
    for p in paths:
        url = upload(p)
        infos.append({
            "url": url,
            "mime_type": "image/png",
            "prompt": f"[{p.name}] {prompt}",
        })
        print(f"uploaded {p.name}", flush=True)
    args = {"image_info": infos}
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as f:
        json.dump(args, f, ensure_ascii=False)
        tmp = f.name
    code, out, err = run([MCODE, "connector", "call", "connector__matrix__describe_images", "--args-file", tmp])
    Path(tmp).unlink(missing_ok=True)
    if code != 0:
        print("CALL FAILED", code)
        print(out[-2000:])
        print(err[-2000:])
        return
    print(out)


if __name__ == "__main__":
    main()
