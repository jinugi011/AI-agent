"""FBX · GLB 에셋에서 뼈대와 동작만 뽑아 작은 npz 로 남긴다:
blender -b --factory-startup --python-exit-code 1 --python <이 파일> -- <입력> <출력.npz>

모든 값은 glTF 축(Y 위)의 월드 좌표다. 메시는 읽자마자 버려서 큰 파일도 빨리 끝난다.
npz: names, parents(번호, 없으면 -1), rest(뼈,4,4), clips(이름들), fps, clip_<번호>(프레임,뼈,7: 쿼터니언 xyzw + 위치)
마지막 줄에 {"bones", "clips"} 를 JSON 으로 적는다.
"""
import json
import re
import sys

import bpy
import numpy as np

source, target = sys.argv[sys.argv.index("--") + 1:][:2]
MAX_FRAMES = 60_000

bpy.ops.wm.read_factory_settings(use_empty=True)
if source.lower().endswith(".fbx"):
    bpy.ops.import_scene.fbx(filepath=source)
else:
    # Blender 는 장면의 초당 장수로 키를 놓는다: 파일의 키 간격에 먼저 맞춘다
    with open(source, "rb") as f:
        head = f.read(20)
        doc = json.loads(f.read(int.from_bytes(head[12:16], "little")))
    inputs = {s["input"] for a in doc.get("animations", []) for s in a["samplers"]}
    keys = [doc["accessors"][i] for i in inputs]
    rates = [(k["count"] - 1) / (k["max"][0] - k["min"][0]) for k in keys if k["count"] > 2 and k["max"][0] > k["min"][0]]
    bpy.context.scene.render.fps = min(120, max(24, round(max(rates, default=30))))
    bpy.ops.import_scene.gltf(filepath=source, bone_heuristic="BLENDER", import_pack_images=False)

rigs = [o for o in bpy.data.objects if o.type == "ARMATURE"]
if not rigs:
    raise SystemExit("NO_RIG")
arm = max(rigs, key=lambda o: len(o.data.bones))
for o in [o for o in bpy.data.objects if o.type == "MESH"]:
    bpy.data.objects.remove(o, do_unlink=True)

scene, ad = bpy.context.scene, arm.animation_data or arm.animation_data_create()
for t in ad.nla_tracks:
    t.mute = True
ad.action = None
Y_UP = np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1]], float)
bones = list(arm.data.bones)  # 부모가 먼저 온다
number = {b.name: i for i, b in enumerate(bones)}
posed = [arm.pose.bones[b.name] for b in bones]
rest = Y_UP @ np.array(arm.matrix_world) @ np.array([np.array(b.matrix_local) for b in bones])



def packed(m):
    """(…,4,4) → (…,7). 크기는 버린다"""
    a = m[..., :3, :3] / np.linalg.norm(m[..., :3, :3], axis=-2, keepdims=True)
    t = np.stack([a[..., 0, 0] + a[..., 1, 1] + a[..., 2, 2], a[..., 0, 0] - a[..., 1, 1] - a[..., 2, 2],
                  a[..., 1, 1] - a[..., 0, 0] - a[..., 2, 2], a[..., 2, 2] - a[..., 0, 0] - a[..., 1, 1]], -1)
    x, y, z = a[..., 2, 1] - a[..., 1, 2], a[..., 0, 2] - a[..., 2, 0], a[..., 1, 0] - a[..., 0, 1]
    xy, xz, yz = a[..., 0, 1] + a[..., 1, 0], a[..., 0, 2] + a[..., 2, 0], a[..., 1, 2] + a[..., 2, 1]
    # 가장 큰 성분으로 나누는 식을 골라 어느 각도에서도 정확하다
    ways = np.stack([np.stack([x, y, z, 1 + t[..., 0]], -1), np.stack([1 + t[..., 1], xy, xz, x], -1),
                     np.stack([xy, 1 + t[..., 2], yz, y], -1), np.stack([xz, yz, 1 + t[..., 3], z], -1)], -2)
    q = np.take_along_axis(ways, t.argmax(-1)[..., None, None], -2)[..., 0, :]
    return np.concatenate([q / np.linalg.norm(q, axis=-1, keepdims=True), m[..., :3, 3]], -1)


out, names, total, seen = {}, [], 0, {}
for action in bpy.data.actions:
    slots = [s for s in action.slots if s.target_id_type in ("OBJECT", "UNSPECIFIED")]
    # 이 뼈대의 뼈를 움직이는 동작만 (모양 키 · 카메라 동작은 뺀다)
    moved = {m.group(1) for layer in action.layers for strip in layer.strips for bag in strip.channelbags for c in bag.fcurves
             if (m := re.match(r'pose\.bones\["(.+?)"\]', c.data_path))}
    if not slots or not moved & set(number):
        continue
    first, last = (int(round(x)) for x in action.frame_range)
    total += last - first + 1
    if total > MAX_FRAMES:
        raise SystemExit("TOO_LONG")
    for p in posed:
        p.matrix_basis.identity()
    ad.action = action
    ad.action_slot = next((s for s in slots if s.name_display == arm.name), slots[0])
    frames = np.empty((last - first + 1, len(bones), 4, 4), np.float64)
    for k in range(len(frames)):
        scene.frame_set(first + k)
        world = Y_UP @ np.array(arm.matrix_world)
        frames[k] = world @ np.array([p.matrix[:] for p in posed], float)
    name = action.name.rsplit("|", 1)[-1]
    seen[name] = seen.get(name, 0) + 1
    names.append(name if seen[name] == 1 else f"{name}_{seen[name]}")
    out[f"clip_{len(names) - 1}"] = packed(frames).astype(np.float32)

np.savez_compressed(target, names=[b.name for b in bones], parents=[number[b.parent.name] if b.parent else -1 for b in bones],
                    rest=rest, clips=np.array(names, dtype=str), fps=scene.render.fps / scene.render.fps_base, **out)
print(json.dumps({"bones": len(bones), "clips": names}, ensure_ascii=False))
