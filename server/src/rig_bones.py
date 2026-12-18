"""리깅된 GLB 의 손가락 뼈를 줄인다: python -c <이 파일> <스튜디오 폴더> <입력.glb> <출력.glb> <knuckles|body>

knuckles: 손가락마다 첫 마디 하나만 · body: 손가락 뼈 없이 손까지만.
없앤 뼈의 무게는 남은 가장 가까운 윗뼈로 옮긴다. 뼈 찾기와 GLB 읽기·쓰기는 스튜디오(image_to_3dlab)의 것을 쓴다.
"""
import os
import sys
from pathlib import Path

studio, source, target, detail = sys.argv[1:5]
sys.path[:0] = [studio, str(Path(studio) / "scripts")]

import numpy as np
from image_to_3dlab.bone_names import _chunks, _pack, _view
from kimodo_retarget import map_skintokens_to_soma
from rig_check import Y_UP, skeleton

parents, heads = skeleton(Path(source))
roles, _ = map_skintokens_to_soma(parents, heads, up=Y_UP)
finger = {b for b, r in roles.items() if "Hand" in r and not r.endswith("Hand")}
gone = finger if detail == "body" else {b for b in finger if parents[b] in finger}

version, doc, binary = _chunks(Path(source).read_bytes())
binary = bytearray(binary)
nodes = doc["nodes"]
up = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
joints = {j for s in doc.get("skins", []) for j in s["joints"]}
drop = {i for i in joints if nodes[i].get("name") in gone}


def keeper(i):
    while i in drop:
        i = up[i]
    return i


done = set()  # 같은 accessor 를 나눠 쓰는 조각을 두 번 바꾸지 않는다
for node in nodes:
    if "skin" not in node or "mesh" not in node:
        continue
    old = doc["skins"][node["skin"]]["joints"]
    new = [j for j in old if j not in drop]
    slot = np.array([new.index(keeper(j)) for j in old])
    for primitive in doc["meshes"][node["mesh"]]["primitives"]:
        a = primitive["attributes"]
        sets = sorted(int(k[7:]) for k in a if k.startswith("JOINTS_"))
        key = tuple(a[f"JOINTS_{n}"] for n in sets)
        if not sets or key in done:
            continue
        done.add(key)
        js = [_view(doc, binary, a[f"JOINTS_{n}"]) for n in sets]
        ws = [_view(doc, binary, a[f"WEIGHTS_{n}"]) for n in sets]
        j = slot[np.concatenate(js, axis=1).astype(np.int64)]
        w = np.concatenate(ws, axis=1).copy()
        # 한 점에서 같은 뼈가 여러 번 나오면 앞자리에 합친다
        wide = w.astype(np.float64 if w.dtype.kind == "f" else np.int64)
        for k in range(1, j.shape[1]):
            for m in range(k):
                same = (j[:, k] == j[:, m]) & (wide[:, k] > 0)
                wide[same, m] += wide[same, k]
                wide[same, k] = 0
        j[wide == 0] = 0
        for n in range(len(sets)):
            js[n][:] = j[:, n * 4:n * 4 + 4]
            ws[n][:] = wide[:, n * 4:n * 4 + 4]

for skin in doc.get("skins", []):
    keep = [k for k, j in enumerate(skin["joints"]) if j not in drop]
    if "inverseBindMatrices" in skin:
        a = dict(doc["accessors"][skin["inverseBindMatrices"]])
        view = doc["bufferViews"][a["bufferView"]]
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        ibm = np.frombuffer(bytes(binary[start:start + 64 * a["count"]]), "<f4").reshape(-1, 16)[keep]
        binary += b"\0" * (-len(binary) % 4)
        doc["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": ibm.nbytes})
        binary += ibm.tobytes()
        a.update(bufferView=len(doc["bufferViews"]) - 1, byteOffset=0, count=len(keep))
        doc["accessors"].append(a)
        skin["inverseBindMatrices"] = len(doc["accessors"]) - 1
    skin["joints"] = [skin["joints"][k] for k in keep]

# 뼈 노드를 빼고 번호를 다시 매긴다. 뼈에 달린 뼈 아닌 노드(있다면)는 남는 윗뼈가 아니라 그대로 둘 수 없으므로 거절한다
for i in drop:
    if any(c not in drop for c in nodes[i].get("children", [])):
        raise SystemExit("a finger bone carries another object")
order = [i for i in range(len(nodes)) if i not in drop]
number = {old: new for new, old in enumerate(order)}
for n in nodes:
    if "children" in n:
        n["children"] = [number[c] for c in n["children"] if c in number]
        if not n["children"]:
            del n["children"]
doc["nodes"] = [nodes[i] for i in order]
for s in doc.get("scenes", []):
    s["nodes"] = [number[i] for i in s.get("nodes", [])]
for skin in doc.get("skins", []):
    skin["joints"] = [number[j] for j in skin["joints"]]
    if "skeleton" in skin:
        skin["skeleton"] = number[skin["skeleton"]]
for clip in doc.get("animations", []):
    clip["channels"] = [c for c in clip["channels"] if c["target"].get("node") not in drop]
    used = sorted({c["sampler"] for c in clip["channels"]})
    clip["samplers"] = [clip["samplers"][k] for k in used]
    for c in clip["channels"]:
        c["sampler"] = used.index(c["sampler"])
        if "node" in c["target"]:
            c["target"]["node"] = number[c["target"]["node"]]
doc["buffers"][0]["byteLength"] = len(binary) + (-len(binary) % 4)

Path(target).parent.mkdir(parents=True, exist_ok=True)
part = f"{target}.{os.getpid()}.part"
Path(part).write_bytes(_pack(version, doc, bytes(binary)))
os.replace(part, target)
print(len(joints) - len(drop))
