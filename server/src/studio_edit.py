"""그림을 글대로 다듬는다 (FLUX.2 편집): python -c <이 파일> <입력.png> <출력.png> <글> <seed>  (스튜디오 폴더에서)

3D 모델(Pixal3D)은 그림만 읽으므로, 글은 먼저 그림에 반영한다. 원본을 참고 그림으로 주어 인물 · 자세 · 구도를 유지한다.
"""
import os
import sys
from pathlib import Path

source, target, words, seed = sys.argv[1:5]
sys.path[:0] = [str(Path("viewer").resolve()), str(Path.cwd())]

import image_api as api
from image_to_3dlab.back_view import reference_on_grey
from PIL import Image

engine = next((e for e in api.suggested_order() if e.vision_file is None and api.usable(e, edit=True)), None)
if engine is None:
    sys.exit("the picture engine (FLUX.2) is not installed yet")
picture = reference_on_grey(Image.open(source))
scale = min(1.0, 1536 / max(picture.size))
if max(picture.size) * scale < 1024:
    scale = 1024 / max(picture.size)
settings = api.clean_settings({"width": round(picture.width * scale), "height": round(picture.height * scale), "seed": int(seed), "steps": 8}, engine)
size = (settings["width"], settings["height"])
reference = Path(target).with_suffix(".ref.png")
picture.resize(size, Image.LANCZOS).save(reference)
words = " ".join(words.split()).rstrip(".")
prompt = (f"Edit the reference picture: {words}. Everything the edit does not mention stays exactly as in the reference picture: "
          "the same subject, face, pose, framing, proportions, colours and art style. "
          "The whole subject is in view on a plain light grey background, with crisp, clearly defined details.")
command = api.build_command(prompt, settings, Path(target), api.resolve_weights(engine), reference=reference, engine=engine)
os.execv(command[0], command)  # 프로세스를 그대로 넘겨, 멈추면 그림 엔진도 함께 끝난다
