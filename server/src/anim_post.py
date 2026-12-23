"""2D 애니메이션: 그림 준비와, 영상 → 게임용 프레임 · 스프라이트 시트
python -c <이 파일> <스튜디오 폴더> prep <그림> <출력.png> '{"size": 480}'
    배경을 지운 캐릭터를 정사각 캔버스(단색 바탕) 가운데 아래에 놓는다. 영상 모델이 캐릭터만 움직이게
python -c <이 파일> <스튜디오 폴더> post <영상.mp4> <출력 폴더> '<설정 JSON>'
python -c <이 파일> <스튜디오 폴더> cutout <그림|그림…> <출력.png|출력.png…> '{}'
    일러스트: 그림마다 배경을 지운 투명 PNG

설정: {"cells": 고를 장 수(0 = 전부), "loop": 첫 장과 가장 닮은 장에서 끊어 반복되게 할지, "cell": 칸 크기(px),
       "pixel": 픽셀아트 가로 크기(0 = 끔), "colors": 픽셀아트 색 수, "fps": 재생 속도, "matte": 배경을 지울지}
결과: frames/frame_000.png …, sheet.png, sheet.json, preview.gif. 마지막 줄에 요약 JSON.
배경 제거는 3D 스튜디오(image_to_3dlab)의 BiRefNet 을 쓴다.

컷신 (2D 영상 모델의 파이썬, PyAV 로 H.264):
python -c <이 파일> <스튜디오 폴더> last <영상.mp4> <출력.png> '{}'      마지막 장면을 그림으로 (이어 만들기)
python -c <이 파일> <스튜디오 폴더> cut <영상.mp4> <출력 폴더> '{"prev": 앞 영상 또는 ""}'
    poster.png(첫 장면), prev 가 있으면 앞 영상 + 이번 영상(첫 장 빼고)을 이은 full.mp4
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

studio, step, video, out, raw = sys.argv[1:6]
opt = json.loads(raw)
sys.path[:0] = [studio]
BACKDROP = (200, 200, 200)

def frames_of(path):
    import av

    with av.open(path) as f:
        rate = f.streams.video[0].average_rate
        return [fr.to_image() for fr in f.decode(video=0)], rate


if step == "last":
    import av

    last = None
    with av.open(video) as f:
        for fr in f.decode(video=0):
            last = fr
    if last is None:
        raise SystemExit("NO_FRAMES")
    last.to_image().convert("RGB").save(out)
    print(json.dumps({"size": [last.width, last.height]}))
    raise SystemExit(0)

if step == "cut":
    import av

    out = Path(out)
    clip, rate = frames_of(video)
    if not clip:
        raise SystemExit("NO_FRAMES")
    if opt.get("poster", True):
        clip[0].convert("RGB").save(out / "poster.png")
    made = {"frames": len(clip), "seconds": round(len(clip) / float(rate), 2), "size": list(clip[0].size)}
    if opt.get("prev"):
        before, _ = frames_of(opt["prev"])
        whole = before + clip[1:]  # 이번 첫 장 = 앞 영상의 끝 장
        with av.open(str(out / "full.mp4"), "w") as o:
            st = o.add_stream("libx264", rate=rate)
            cc = st.codec_context
            cc.width, cc.height = clip[0].size
            cc.pix_fmt = "yuv420p"
            cc.options = {"crf": "18", "preset": "medium"}
            for im in whole:
                if im.size != clip[0].size:
                    im = im.resize(clip[0].size, Image.LANCZOS)
                for pk in st.encode(av.VideoFrame.from_image(im.convert("RGB"))):
                    o.mux(pk)
            for pk in st.encode():
                o.mux(pk)
        made["full_frames"] = len(whole)
        made["full_seconds"] = round(len(whole) / float(rate), 2)
    print(json.dumps(made))
    raise SystemExit(0)

import cv2

if step == "prep":
    from image_to_3dlab.matte import cut_out, new_session

    picture = Image.open(video)
    cut, _ = cut_out(picture, new_session())
    a = np.asarray(cut)[..., 3]
    ys, xs = np.nonzero(a > 16)
    if not len(xs):
        raise SystemExit("EMPTY")
    cut = cut.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    side = int(opt.get("size") or 480)
    # 칼을 휘두르거나 걸을 자리를 남긴다: 키는 캔버스의 70 %, 발은 바닥에서 조금 위
    k = min(0.70 * side / cut.height, 0.55 * side / cut.width)
    cut = cut.resize((max(1, round(cut.width * k)), max(1, round(cut.height * k))), Image.LANCZOS)
    canvas = Image.new("RGBA", (side, side), BACKDROP + (255,))
    canvas.alpha_composite(cut, ((side - cut.width) // 2, round(side * 0.93) - cut.height))
    canvas.convert("RGB").save(out)
    print(json.dumps({"size": side}))
    raise SystemExit(0)

if step == "cutout":
    # 일러스트: 그림마다 배경을 지운 PNG (video = 입력 그림들을 | 로 이은 것, out = 출력들을 | 로 이은 것)
    from image_to_3dlab.matte import cut_out, new_session

    session = new_session()
    done = []
    for src, dst in zip(video.split("|"), out.split("|")):
        cut, _ = cut_out(Image.open(src), session)
        if not (np.asarray(cut)[..., 3] > 16).any():
            continue
        cut.save(dst)
        done.append(Path(dst).name)
    print(json.dumps({"cutouts": done}))
    raise SystemExit(0)

out = Path(out)
(out / "frames").mkdir(parents=True, exist_ok=True)

# ---- 영상 읽기 -----------------------------------------------------------------
cap = cv2.VideoCapture(video)
source = []
while True:
    ok, bgr = cap.read()
    if not ok:
        break
    source.append(Image.fromarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)))
if len(source) < 2:
    raise SystemExit("NO_FRAMES")
seam = None
if opt.get("loop") and len(source) > 8:
    # 반복: 뒤쪽 절반에서 첫 장과 가장 닮은 장을 찾아 그 앞에서 끊는다 (그 장 → 첫 장으로 이어진다)
    small = np.stack([np.asarray(f.convert("L").resize((64, 64), Image.BILINEAR), dtype=np.float32) for f in source])
    diff = np.abs(small - small[0]).mean((1, 2))
    k = len(source) // 2 + int(np.argmin(diff[len(source) // 2:]))
    seam = round(float(diff[k]), 2)
    source = source[:k]
want = int(opt.get("cells") or 0)
pick = np.linspace(0, len(source), want, endpoint=False).round().astype(int) if 0 < want < len(source) else np.arange(len(source))
frames = [source[i] for i in pick]

# ---- 배경 지우기 ---------------------------------------------------------------
if opt.get("matte", True):
    from image_to_3dlab.matte import cut_out, new_session

    session = new_session()
    frames = [cut_out(f, session)[0] for f in frames]
else:
    frames = [f.convert("RGBA") for f in frames]

# ---- 모든 장을 같은 틀로: 캐릭터가 차지한 곳을 모아 자르고, 발을 칸 아래 가운데에 둔다 -----------
alpha = np.stack([np.asarray(f)[..., 3] for f in frames])
seen = (alpha > 16).any(0)
if not seen.any():
    raise SystemExit("EMPTY")
ys, xs = np.nonzero(seen)
pad = 4
box = (max(xs.min() - pad, 0), max(ys.min() - pad, 0), min(xs.max() + pad + 1, alpha.shape[2]), min(ys.max() + pad + 1, alpha.shape[1]))
w, h = box[2] - box[0], box[3] - box[1]
cell = int(opt.get("cell") or 256)
pixel = int(opt.get("pixel") or 0)
side = pixel or cell
scale = side / max(w, h)
size = (max(1, round(w * scale)), max(1, round(h * scale)))


def place(f):
    part = f.crop(box).resize(size, Image.BOX if pixel else Image.LANCZOS)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(part, ((side - size[0]) // 2, side - size[1]))
    return canvas


frames = [place(f) for f in frames]

# ---- 픽셀아트: 모든 장이 한 팔레트를 쓰고, 반투명 없이 ------------------------------------
if pixel:
    colors = int(opt.get("colors") or 24)
    strip = Image.new("RGB", (side * len(frames), side))
    for i, f in enumerate(frames):
        strip.paste(f.convert("RGB"), (i * side, 0), f)
    palette = strip.quantize(colors=colors, method=Image.Quantize.MEDIANCUT)
    solid = []
    for f in frames:
        rgb = f.convert("RGB").quantize(palette=palette, dither=Image.Dither.NONE).convert("RGBA")
        a = (np.asarray(f)[..., 3] >= 128).astype(np.uint8) * 255
        rgb.putalpha(Image.fromarray(a))
        solid.append(rgb)
    frames = solid

# ---- 내보내기 ------------------------------------------------------------------
fps = float(opt.get("fps") or 12)
for i, f in enumerate(frames):
    f.save(out / "frames" / f"frame_{i:03d}.png")
cols = min(len(frames), 8)
rows = -(-len(frames) // cols)
sheet = Image.new("RGBA", (cols * side, rows * side), (0, 0, 0, 0))
cells = []
for i, f in enumerate(frames):
    x, y = (i % cols) * side, (i // cols) * side
    sheet.paste(f, (x, y))
    cells.append({"name": f"frame_{i:03d}", "x": x, "y": y, "w": side, "h": side})
sheet.save(out / "sheet.png")
info = {"image": "sheet.png", "size": [sheet.width, sheet.height], "cell": [side, side], "columns": cols, "rows": rows, "count": len(frames),
        "fps": fps, "loop": bool(opt.get("loop")), "pivot": [0.5, 0.0], "pixel_art": bool(pixel), "frames": cells}
(out / "sheet.json").write_text(json.dumps(info, ensure_ascii=False, indent=1))

# 미리보기: 작은 픽셀아트는 키워서 본다. GIF 는 투명을 한 색으로만 알아서 바닥을 회색으로 깐다
look = max(1, 256 // side)
gif = []
for f in frames:
    bg = Image.new("RGBA", f.size, (58, 61, 68, 255))
    bg.alpha_composite(f)
    gif.append(bg.convert("RGB").resize((side * look, side * look), Image.NEAREST if pixel else Image.LANCZOS))
gif[0].save(out / "preview.gif", save_all=True, append_images=gif[1:], duration=round(1000 / fps), loop=0, disposal=2)
print(json.dumps({"count": len(frames), "cell": side, "source_frames": len(source), "sheet": [sheet.width, sheet.height], "seam": seam}))
