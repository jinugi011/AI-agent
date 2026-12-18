"""3D 스튜디오(AssetFurnace)를 켠다: python -c <이 파일> <포트> <얼굴 정밀 시작 파일>  (스튜디오 폴더에서)

스튜디오의 texture_size 는 줄이는 상한일 뿐이고 텍스처를 굽는 크기(atlas)는 2048 로 고정이라,
4096 을 골라도 선명해지지 않는다. 스튜디오 파일은 고치지 않고 켤 때 두 곳만 바꾼다. 모양이 달라져 안 맞으면 그냥 원래대로 켠다.
"""
import runpy
import sys
from pathlib import Path

port, hero = sys.argv[1:3]
sys.path.insert(0, str(Path("viewer").resolve()))
try:
    import activity_api
    import finish_api

    if "atlas" in finish_api.DEFAULT_SETTINGS and "atlas" not in activity_api.FINISH_KEYS:
        activity_api.FINISH_KEYS = (*activity_api.FINISH_KEYS, "atlas")
    route = Path(finish_api.HERO_WORKER).resolve()
    Path(hero).write_text(f'''"""얼굴 정밀: --texture-size 만큼의 크기로 굽는다 (studio_boot.py 가 만든 파일)"""
import sys
sys.path.insert(0, {str(route.parent)!r})
import hero_route
size = sys.argv[sys.argv.index("--texture-size") + 1] if "--texture-size" in sys.argv else "2048"
flags = hero_route.FINISH_FLAGS
for name in ("--atlas", "--texture-size"):
    if name in flags and int(size) >= 1024:
        flags[flags.index(name) + 1] = size
if __name__ == "__main__":
    raise SystemExit(hero_route.main())
''', encoding="utf-8")
    finish_api.HERO_WORKER = Path(hero)
except Exception as e:
    print(f"[yang] 텍스처 크기 연결을 건너뜁니다: {e!r}", flush=True)

sys.argv = ["viewer/serve.py", "--no-browser", "--port", port]
runpy.run_path("viewer/serve.py", run_name="__main__")
