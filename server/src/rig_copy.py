"""다른 에셋의 뼈대와 동작을 리깅된 GLB 에 옮긴다:
python -c <이 파일> <스튜디오 폴더> <대상.glb> <원본.npz> <출력.glb> <rig|motion>

rig: 원본의 뼈 이름 · 구조를 대상의 관절 자리에 맞춰 넣고, 피부 무게를 부위끼리 옮긴다. 동작도 함께 들어간다
motion: 대상의 뼈대는 그대로 두고 동작만 옮긴다
원본.npz 는 rig_read.py 가 만든 것이다. 두 뼈대는 부위(Unity 휴머노이드 이름)로 짝짓는다: 이름으로 먼저, 안 되면 생김새로.
기본 자세(T자 · A자) 차이는 팔다리 방향으로 고치고, 골반 이동은 다리 길이 비율로 줄이거나 늘린다.
마지막 줄에 {"bones", "clips", "matched"(짝지은 부위), "freed"(손에서 뗀 옷의 점), "extra"} 를 JSON 으로 적는다.
"""
import json
import os
import re
import sys
from pathlib import Path

import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

LIMBS = [f"{s}{b}" for s in ("Left", "Right") for b in ("UpperArm", "LowerArm", "UpperLeg", "LowerLeg")]
NEXT = {"UpperArm": "LowerArm", "LowerArm": "Hand", "UpperLeg": "LowerLeg", "LowerLeg": "Foot"}
NEEDED = ["Hips", "Head"] + LIMBS + [f"{s}{b}" for s in ("Left", "Right") for b in ("Hand", "Foot")]
PART = {
    "Hips": "hips?|pelvis", "Neck": "neck|neck0?1", "Head": "head",
    "Shoulder": "shoulder|clavicle|collar(bone)?", "UpperArm": "upperarm|uparm|arm", "LowerArm": "lowerarm|forearm|lowarm",
    "Hand": "hand|wrist", "UpperLeg": "upperleg|upleg|thigh", "LowerLeg": "lowerleg|lowleg|leg|calf|shin",
    "Foot": "foot|ankle", "Toes": "toes?|toebase|ball",
}
FINGER = {"Thumb": "thumb", "Index": "index", "Middle": "middle|mid", "Ring": "ring", "Little": "little|pinky"}
KNUCKLE = ("Proximal", "Intermediate", "Distal")


# ---- 부위 찾기 ----------------------------------------------------------------
def split_side(name):
    """('Left'|'Right'|'', 소문자 이름). mixamorig:LeftArm · upperarm_l · Bip01 L Thigh · UpperArmL · arm.R"""
    s = re.split(r"[:|]", name)[-1]
    s = re.sub(r"^(Bip\d*|mixamorig\d*|DEF|ORG)[\s_.\-]+", "", s, flags=re.I)
    for pattern in (r"(?i)^(left|right)[\s_.\-]*(.+)$", r"^([LRlr])[\s_.\-]+(.+)$"):
        if m := re.match(pattern, s):
            return ("Left" if m[1][0] in "lL" else "Right"), re.sub(r"[\s_.\-]", "", m[2]).lower()
    for pattern in (r"(?i)^(.+?)[\s_.\-]*(left|right)$", r"^(.+?)[\s_.\-]+([LRlr])$", r"^(.*[a-z0-9])([LR])$"):
        if m := re.match(pattern, s):
            return ("Left" if m[2][0] in "lL" else "Right"), re.sub(r"[\s_.\-]", "", m[1]).lower()
    return "", re.sub(r"[\s_.\-]", "", s).lower()


def by_name(names, parents):
    """{부위: 뼈 번호}. 꼭 필요한 부위가 하나라도 없으면 빈 것"""
    roles, fingers = {}, {}
    for i, name in enumerate(names):
        side, s = split_side(name)
        for part, pattern in PART.items():
            if re.fullmatch(pattern, s) and bool(side) != (part in ("Hips", "Neck", "Head")):
                roles.setdefault(side + part, i)
        for part, pattern in FINGER.items():
            if side and re.fullmatch(rf"(hand)?({pattern})(finger)?(\d+|proximal|intermediate|distal)?", s):
                fingers.setdefault(side + part, []).append(i)
    if any(r not in roles for r in NEEDED):
        return {}
    for finger, chain in fingers.items():
        roles.update({finger + k: i for k, i in zip(KNUCKLE, chain)})
    # 등뼈는 이름이 제각각이라 골반과 두 팔이 갈라지는 곳 사이의 뼈로 정한다
    def path(i):
        out = []
        while i >= 0:
            out.append(i)
            i = parents[i]
        return out
    arm = set(path(roles["RightUpperArm"]))
    trunk = [i for i in path(roles["LeftUpperArm"]) if i in arm]
    if roles["Hips"] not in trunk:
        return {}
    roles.update(trunk_roles(trunk[:trunk.index(roles["Hips"])][::-1]))
    return roles


def trunk_roles(chain):
    if not chain:
        return {}
    if len(chain) == 1:
        return {"Spine": chain[0]}
    if len(chain) == 2:
        return {"Spine": chain[0], "Chest": chain[1]}
    return {"Spine": chain[0], "Chest": chain[len(chain) // 2], "UpperChest": chain[-1]}


def roles_of(names, parents, rest):
    found = by_name(names, parents)
    if found:
        return found
    label = [f"b{i}" for i in range(len(names))]
    # 골반 위의 뼈(root 등)는 갈라지는 곳까지 건너뛴다
    kids = {i: [k for k, p in enumerate(parents) if p == i] for i in range(-1, len(names))}
    top = max(kids[-1], key=lambda r: sum(r in chain_up(i, parents) for i in range(len(names))))
    while len(kids[top]) == 1:
        top = kids[top][0]
    below = [i for i in range(len(names)) if top in chain_up(i, parents)]
    up = {label[i]: None if i == top else label[parents[i]] for i in below}
    try:
        mapping, _ = map_skintokens_to_soma(up, {label[i]: rest[i][:3, 3] for i in below}, up=Y_UP)
        found = {role: int(b[1:]) for b, role in engine_names(up, mapping).items()}
    except (ValueError, KeyError, IndexError, StopIteration) as e:
        print(e, file=sys.stderr)
        return {}
    # 손가락이 다섯이 아니면 어느 것인지 알 수 없으니 손을 따라가게 둔다
    return found if all(r in found for r in NEEDED) else {}


def chain_up(i, parents):
    out = set()
    while i >= 0:
        out.add(i)
        i = parents[i]
    return out


# ---- 계산 ---------------------------------------------------------------------
def unit(v):
    return v / max(np.linalg.norm(v), 1e-12)


def swing(a, b):
    """a 방향을 b 방향으로 돌리는 가장 짧은 회전"""
    a, b = unit(a), unit(b)
    c = float(a @ b)
    if c < -0.9999:
        side = unit(np.cross(a, [1.0, 0, 0] if abs(a[0]) < 0.9 else [0, 1.0, 0]))
        return 2 * np.outer(side, side) - np.eye(3)
    x, y, z = np.cross(a, b)
    k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return np.eye(3) + k + k @ k / (1 + c)


def pure(m):
    """크기를 뺀 회전"""
    u, _, v = np.linalg.svd(m[..., :3, :3])
    return u @ v


def matrix(q):
    x, y, z, w = np.moveaxis(q, -1, 0)
    return np.stack([np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], -1),
                     np.stack([2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], -1),
                     np.stack([2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)], -1)], -2)


def quaternion(m):
    """(…,3,3) → (…,4) xyzw. 앞 프레임과 부호를 맞춘다"""
    wxyz = matrices_to_quaternions(m.reshape(-1, 3, 3)).reshape(*m.shape[:-2], 4)
    q = np.concatenate([wxyz[..., 1:], wxyz[..., :1]], -1)
    if q.ndim == 3:
        flip = np.sign((q[1:] * q[:-1]).sum(-1))
        q[1:] *= np.cumprod(np.where(flip == 0, 1, flip), axis=0)[..., None]
    return q


def local_matrix(n):
    if "matrix" in n:
        return np.array(n["matrix"], float).reshape(4, 4).T
    m = np.eye(4)
    m[:3, :3] = matrix(np.array(n.get("rotation", [0, 0, 0, 1]), float)) * np.array(n.get("scale", [1, 1, 1]), float)
    m[:3, 3] = n.get("translation", [0, 0, 0])
    return m


def facing(rest, roles):
    """왼쪽 · 위 · 앞을 세로로 세운 것"""
    p = lambda r: rest[roles[r]][:3, 3]
    left = p("LeftUpperArm") - p("RightUpperArm") + p("LeftUpperLeg") - p("RightUpperLeg")
    left = unit(left * [1, 0, 1])
    return np.stack([left, Y_UP, np.cross(left, Y_UP)], 1)


def fit(names, parents, rest, roles, goal, goal_roles):
    """원본 뼈대를 대상 몸에 맞춘다: 부위마다 (원본 → 대상) 기본 자세 회전과 새 자리"""
    turn = {}
    for side in ("Left", "Right"):
        for part, tip in NEXT.items():
            a, b = side + part, side + tip
            here = goal[goal_roles[b]][:3, 3] - goal[goal_roles[a]][:3, 3]
            there = rest[roles[b]][:3, 3] - rest[roles[a]][:3, 3]
            turn[a] = swing(there, here)
        turn[side + "Hand"] = turn[side + "LowerArm"]
    role_at = {i: r for r, i in roles.items()}
    new_turn, new_rest = [], []
    leg = lambda m, r: float(m[r["Hips"]][1, 3] - min(m[r["LeftFoot"]][1, 3], m[r["RightFoot"]][1, 3]))
    scale = leg(goal, goal_roles) / leg(rest, roles)
    for i, name in enumerate(names):
        role, p = role_at.get(i), parents[i]
        # 손가락 · 비틀림 뼈 · 무기 뼈는 윗뼈와 함께 돌지만, 몸통에 붙은 것은 돌지 않는다. 발은 바닥에 붙은 그대로 둔다
        t = turn.get(role)
        if t is None:
            t = np.eye(3) if p < 0 or role in ("Hips", "Spine", "Chest", "UpperChest", "Neck", "Head", "LeftShoulder", "RightShoulder", "LeftUpperLeg",
                                               "RightUpperLeg", "LeftFoot", "RightFoot", "LeftToes", "RightToes") else new_turn[p]
        if role in goal_roles:
            at = goal[goal_roles[role]][:3, 3]
        elif p < 0:
            at = rest[i][:3, 3] * scale
        else:
            at = new_rest[p][:3, 3] + scale * new_turn[p] @ (rest[i][:3, 3] - rest[p][:3, 3])
        m = np.eye(4)
        m[:3, :3], m[:3, 3] = t @ pure(rest[i]), at
        new_turn.append(t)
        new_rest.append(m)
    return np.array(new_turn), np.array(new_rest), scale


# ---- GLB 쓰기 -----------------------------------------------------------------
class Glb:
    def __init__(self, path):
        self.version, self.doc, data = _chunks(Path(path).read_bytes())
        self.data = bytearray(data)

    def add(self, values, kind, target=None, bounds=False):
        d, values = self.doc, np.ascontiguousarray(values)
        self.data += b"\0" * (-len(self.data) % 4)
        view = {"buffer": 0, "byteOffset": len(self.data), "byteLength": values.nbytes}
        if target:
            view["target"] = target
        d["bufferViews"].append(view)
        self.data += values.tobytes()
        a = {"bufferView": len(d["bufferViews"]) - 1, "componentType": {"<f4": 5126, "<u2": 5123}[values.dtype.str], "count": len(values), "type": kind}
        if bounds:
            a.update(min=[float(values.min())], max=[float(values.max())])
        d["accessors"].append(a)
        return len(d["accessors"]) - 1

    def trim(self):
        """아무도 안 쓰는 accessor 와 그 자리를 뺀다"""
        d = self.doc
        used = {}
        def keep(holder, key):
            holder[key] = used.setdefault(holder[key], len(used))
        for m in d["meshes"]:
            for p in m["primitives"]:
                for h, ks in [(p["attributes"], list(p["attributes"])), (p, ["indices"] if "indices" in p else [])] + [(t, list(t)) for t in p.get("targets", [])]:
                    for k in ks:
                        keep(h, k)
        for s in d.get("skins", []):
            if "inverseBindMatrices" in s:
                keep(s, "inverseBindMatrices")
        for a in d.get("animations", []):
            for s in a["samplers"]:
                keep(s, "input"), keep(s, "output")
        d["accessors"] = [d["accessors"][i] for i in used]
        views, data = {}, bytearray()
        holders = [a for a in d["accessors"] if "bufferView" in a] + [i for i in d.get("images", []) if "bufferView" in i]
        holders += [a["sparse"][k] for a in d["accessors"] if "sparse" in a for k in ("indices", "values")]
        for h in holders:
            old = h["bufferView"]
            if old not in views:
                views[old] = dict(d["bufferViews"][old])
                start = views[old].get("byteOffset", 0)
                data += b"\0" * (-len(data) % 4)
                views[old]["byteOffset"] = len(data)
                data += self.data[start:start + views[old]["byteLength"]]
            h["bufferView"] = list(views).index(old)
        d["bufferViews"], self.data = list(views.values()), data

    def save(self, path):
        self.trim()
        self.doc["buffers"][0]["byteLength"] = len(self.data) + (-len(self.data) % 4)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        part = f"{path}.{os.getpid()}.part"
        Path(part).write_bytes(_pack(self.version, self.doc, bytes(self.data)))
        os.replace(part, path)


def drop_nodes(doc, gone):
    """노드를 빼고 번호를 다시 매긴다"""
    if any(c not in gone for i in gone for c in doc["nodes"][i].get("children", [])):
        raise SystemExit("ATTACHED")
    order = [i for i in range(len(doc["nodes"])) if i not in gone]
    number = {old: new for new, old in enumerate(order)}
    for n in doc["nodes"]:
        if "children" in n:
            n["children"] = [number[c] for c in n["children"] if c in number]
            if not n["children"]:
                del n["children"]
    doc["nodes"] = [doc["nodes"][i] for i in order]
    for s in doc["scenes"]:
        s["nodes"] = [number[i] for i in s.get("nodes", []) if i in number]
    return number


def move_weights(glb, slot):
    """피부 무게의 관절 번호를 slot 으로 바꾼다. 한 점에서 같은 뼈가 겹치면 합친다"""
    d, done = glb.doc, {}
    for node in d["nodes"]:
        if "skin" not in node or "mesh" not in node:
            continue
        for primitive in d["meshes"][node["mesh"]]["primitives"]:
            a = primitive["attributes"]
            key = (a["JOINTS_0"], a["WEIGHTS_0"])
            if key not in done:
                w = _weights(d, _view(d, glb.data, key[1]), key[1])
                j = slot[_view(d, glb.data, key[0]).astype(np.int64)]
                for k in range(1, 4):
                    for m in range(k):
                        same = (j[:, k] == j[:, m]) & (w[:, k] > 0)
                        w[same, m] += w[same, k]
                        w[same, k] = 0
                j[w == 0] = 0
                done[key] = (glb.add(j.astype("<u2"), "VEC4", 34962), glb.add(w.astype("<f4"), "VEC4", 34962))
            a["JOINTS_0"], a["WEIGHTS_0"] = done[key]


def free_cloth(glb, roles, parents):
    """손 가까이 늘어진 옷자락이 손 · 아래팔에 잘못 붙어 있으면 뗀다: 표면을 따라가 몸통에서 이어지는 조각만 고친다. 고친 점의 수를 돌려준다"""
    d, fixed, done = glb.doc, 0, set()
    for node in d["nodes"]:
        if "skin" not in node or "mesh" not in node:
            continue
        for primitive in d["meshes"][node["mesh"]]["primitives"]:
            a = primitive["attributes"]
            key = (a["JOINTS_0"], a["WEIGHTS_0"])
            if key in done or "indices" not in primitive or primitive.get("mode", 4) != 4:
                continue
            done.add(key)
            points = _array(glb, a["POSITION"], 3).astype(float)
            # 텍스처 경계에서 갈라진 점은 같은 자리면 하나로 본다
            _, weld = np.unique(np.round(points / (np.ptp(points, axis=0).max() * 1e-5)).astype(np.int64), axis=0, return_inverse=True)
            weld = weld.reshape(-1)
            size = weld.max() + 1
            tri = weld[_array(glb, primitive["indices"], 1).reshape(-1, 3).astype(np.int64)]
            edge = np.concatenate([tri[:, [0, 1]], tri[:, [1, 2]], tri[:, [2, 0]]])
            edge = np.concatenate([edge, edge[:, ::-1]])
            near = coo_matrix((np.ones(len(edge)), (edge[:, 0], edge[:, 1])), shape=(size, size)).tocsr()
            near.data[:] = 1
            j = _view(d, glb.data, key[0]).astype(np.int64)
            w = _weights(d, _view(d, glb.data, key[1]), key[1])
            full = np.zeros((size, len(parents)))
            np.add.at(full, (np.repeat(weld, 4), j.reshape(-1)), w.reshape(-1))
            full /= np.maximum(full.sum(1, keepdims=True), 1e-12)
            wrong = np.zeros(size, bool)
            for side in ("Left", "Right"):
                arm = [k for k in range(len(parents)) if roles[side + "LowerArm"] in chain_up(k, parents)]
                held = full[:, arm].sum(1)
                mine = np.flatnonzero(held > 0.02)
                if not len(mine):
                    continue
                _, piece = connected_components(near[mine][:, mine], directed=False)
                # 옷자락 = 둘레가 몸통 · 다리에 붙은 조각. 따로 떨어진 손 조각이나 위팔에서 이어지는 소매는 그대로 둔다
                upper = [roles[side + "UpperArm"]] + ([roles[side + "Shoulder"]] if side + "Shoulder" in roles else [])
                rim = near[mine].tocoo()
                out = held[rim.col] <= 0.02
                count = piece.max() + 1
                body = np.bincount(piece[rim.row[out]], 1 - 2 * full[rim.col[out]][:, upper].sum(1), count)
                body[np.bincount(piece, held[mine]).argmax()] = 0
                loose = body[piece] > 0
                full[np.ix_(mine[loose], arm)] = 0
                wrong[mine[loose]] = True
            left = full.sum(1)
            empty = left < 0.3  # 거의 손에만 붙어 있던 점은 둘레의 옷에서 무게를 받아 온다
            full[~empty] /= left[~empty, None]
            full[empty] = 0
            todo = empty.copy()
            for _ in range(200):
                if not todo.any():
                    break
                spread = near[todo] @ full
                got = spread.sum(1) > 0
                if not got.any():
                    break
                at = np.flatnonzero(todo)[got]
                full[at] = spread[got] / spread[got].sum(1, keepdims=True)
                todo[at] = False
            for _ in range(8):  # 이음매가 각지지 않게 고친 곳만 고른다
                spread = near[wrong] @ full
                full[wrong] = 0.5 * full[wrong] + 0.5 * spread / np.maximum(spread.sum(1, keepdims=True), 1e-12)
            wrong &= ~todo
            rows = np.flatnonzero(wrong[weld])
            if not len(rows):
                continue
            top = np.argsort(-full, axis=1)[:, :4]
            best = np.take_along_axis(full, top, 1)
            best /= np.maximum(best.sum(1, keepdims=True), 1e-12)
            j[rows], w[rows] = np.where(best > 0, top, 0)[weld[rows]], best[weld[rows]]
            new = glb.add(j.astype("<u2"), "VEC4", 34962), glb.add(w.astype("<f4"), "VEC4", 34962)
            for m in d["meshes"]:
                for q in m["primitives"]:
                    b = q["attributes"]
                    if (b.get("JOINTS_0"), b.get("WEIGHTS_0")) == key:
                        b["JOINTS_0"], b["WEIGHTS_0"] = new
            fixed += len(rows)
    return fixed


def _array(glb, index, width):
    a = glb.doc["accessors"][index]
    v = glb.doc["bufferViews"][a["bufferView"]]
    kind = np.dtype({5121: "<u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]])
    return np.ndarray((a["count"], width), kind, bytes(glb.data), v.get("byteOffset", 0) + a.get("byteOffset", 0), (v.get("byteStride") or width * kind.itemsize, kind.itemsize))


def main():
    target, source, output, mode = sys.argv[2:6]
    z = np.load(source)
    names, parents, rest, fps = [str(n) for n in z["names"]], z["parents"].tolist(), z["rest"], float(z["fps"])
    clips = [str(c) for c in z["clips"]]
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    glb = Glb(target)
    # 피부 무게는 한 점에 넷까지로 맞춘다
    small, _ = limit_influences(_pack(glb.version, glb.doc, bytes(glb.data)))
    glb.version, glb.doc, data = _chunks(small)
    glb.data = bytearray(data)
    d = glb.doc
    if len(d.get("skins", [])) != 1:
        raise SystemExit("TARGET_RIG")
    skin, nodes = d["skins"][0], d["nodes"]
    up = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    world = {}
    def place(i):
        if i not in world:
            world[i] = (place(up[i]) if i in up else np.eye(4)) @ local_matrix(nodes[i])
        return world[i]
    joints = skin["joints"]
    where = {j: k for k, j in enumerate(joints)}
    goal = np.array([place(j) for j in joints])
    goal_parents = [where.get(up.get(j), -1) for j in joints]
    goal_names = [nodes[j].get("name", "") for j in joints]
    roles, goal_roles = roles_of(names, parents, rest), roles_of(goal_names, goal_parents, goal)
    if not roles:
        raise SystemExit("SOURCE_NOT_HUMANOID")
    if not goal_roles:
        raise SystemExit("TARGET_NOT_HUMANOID")
    matched = [r for r in roles if r in goal_roles]

    # 원본을 대상과 같은 쪽을 보게 돌린다
    yaw = np.eye(4)
    yaw[:3, :3] = facing(goal, goal_roles) @ facing(rest, roles).T
    rest = yaw @ rest
    turn, fitted, scale = fit(names, parents, rest, roles, goal, goal_roles)
    back = turn.transpose(0, 2, 1)  # 대상의 기본 자세 → 원본의 기본 자세

    freed = free_cloth(glb, goal_roles, goal_parents)
    d["animations"] = []
    if mode == "rig":
        base = goal[0] @ np.array(_floats(glb, skin["inverseBindMatrices"]))[0].T  # 피부 → 월드 (모든 관절이 같다)
        owner = {i: r for r, i in goal_roles.items()}
        slot = []
        for k in range(len(joints)):
            while owner.get(k) not in roles:
                k = goal_parents[k]
                if k < 0:
                    break
            slot.append(roles[owner[k]] if k >= 0 else roles["Hips"])
        move_weights(glb, np.array(slot))
        number = drop_nodes(d, set(joints))
        first = len(d["nodes"])
        shown_rest, shown_parents = fitted, parents
        for i, n in enumerate(names):
            d["nodes"].append({"name": n})
            if parents[i] >= 0:
                d["nodes"][first + parents[i]].setdefault("children", []).append(first + i)
        holder = len(d["nodes"])
        d["nodes"].append({"name": "Rig", "children": [first + i for i, p in enumerate(parents) if p < 0]})
        d["scenes"][d.get("scene", 0)]["nodes"].append(holder)
        ids = [first + i for i in range(len(names))]
        ibm = np.linalg.inv(fitted) @ base
        d["skins"][0] = {"name": "Rig", "joints": ids, "skeleton": holder, "inverseBindMatrices": glb.add(ibm.transpose(0, 2, 1).astype("<f4"), "MAT4")}
        follow, outside = list(range(len(names))), np.broadcast_to(np.eye(4), (len(names), 4, 4))
        lead, on = back, roles
    else:
        shown_rest, shown_parents, ids = goal, goal_parents, joints
        owner = {i: r for r, i in goal_roles.items()}
        follow = [roles.get(owner.get(k), -1) for k in range(len(joints))]  # 원본에 없는 부위는 윗뼈와 함께
        outside = np.array([place(up[j]) if goal_parents[k] < 0 and j in up else np.eye(4) for k, j in enumerate(joints)])
        lead, on = np.array([back[f] if f >= 0 else np.eye(3) for f in follow]), goal_roles

    size = np.linalg.norm(shown_rest[:, :3, :3], axis=1).mean(1)
    still = pure(shown_rest)                             # 월드 기본 회전
    frame = np.array([outside[i] if p < 0 else shown_rest[p] for i, p in enumerate(shown_parents)])
    offset = (np.linalg.inv(frame) @ shown_rest)[:, :3, 3]  # 윗뼈에서 본 자리
    if mode == "rig":
        for i, node in enumerate(ids):
            p = shown_parents[i]
            q = quaternion((still[p].T if p >= 0 else np.eye(3)) @ still[i])
            d["nodes"][node].update(rotation=q.tolist(), translation=offset[i].tolist())
    source_rest = pure(rest)
    source_frame = np.array([np.eye(4) if p < 0 else rest[p] for p in parents])
    source_offset = (np.linalg.inv(source_frame) @ rest)[:, :3, 3]
    contact = [r for r in ("Hips", "Head", "LeftHand", "RightHand", "LeftFoot", "RightFoot", "LeftToes", "RightToes") if r in roles and r in on]
    times = {}
    for c, name in enumerate(clips):
        pose = z[f"clip_{c}"].astype(float)
        spin, spot = yaw[:3, :3] @ matrix(pose[..., :4]), pose[..., 4:] @ yaw[:3, :3].T
        frames = len(pose)
        turned = spin @ source_rest.transpose(0, 2, 1)   # 원본이 기본 자세에서 돈 만큼
        new_spin, new_spot = np.empty((frames, len(ids), 3, 3)), np.empty((frames, len(ids), 3))
        moved = {}
        for i, p in enumerate(shown_parents):
            f = follow[i]
            above = (np.broadcast_to(pure(outside[i]), (frames, 3, 3)), np.broadcast_to(outside[i][:3, 3], (frames, 3)), np.linalg.norm(outside[i][:3, 0])) if p < 0 \
                else (new_spin[:, p], new_spot[:, p], size[p])
            new_spin[:, i] = turned[:, f] @ lead[i] @ still[i] if f >= 0 else above[0] @ (pure(outside[i]) if p < 0 else still[p]).T @ still[i]
            if i == on["Hips"]:
                new_spot[:, i] = shown_rest[i][:3, 3] + scale * (spot[:, roles["Hips"]] - rest[roles["Hips"]][:3, 3])
            else:
                at = np.broadcast_to(offset[i], (frames, 3))
                if mode == "rig" and i not in roles.values():
                    # 무기 · 치마 · 머리카락처럼 스스로 자리를 옮기는 뼈
                    q = parents[i]
                    here = spot[:, i] if q < 0 else np.einsum("fji,fj->fi", spin[:, q], spot[:, i] - spot[:, q])
                    was = rest[i][:3, 3] if q < 0 else source_rest[q].T @ (rest[i][:3, 3] - rest[q][:3, 3])
                    at = at + scale * (here - was)
                new_spot[:, i] = above[1] + above[2] * np.einsum("fij,fj->fi", above[0], at)
        # 허벅지와 정강이 비율이 달라 뜨거나 파묻힌 만큼 골반 높이를 고친다
        low = lambda s, rs, r0: np.min([s[:, rs[r], 1] - r0[rs[r]][1, 3] for r in contact], axis=0)
        lift = scale * low(spot, roles, rest) - low(new_spot, on, shown_rest)
        hips = on["Hips"]
        inside = [i for i in range(len(ids)) if hips in chain_up(i, shown_parents)]
        new_spot[:, inside, 1] += lift[:, None]
        # 윗뼈 기준 값으로 바꿔 쓴다
        if frames not in times:
            times[frames] = glb.add((np.arange(frames) / fps).astype("<f4"), "SCALAR", bounds=True)
        ends = (frames, "ends")  # 가만히 있는 뼈는 처음과 끝만 적는다 (길이는 그대로 남는다)
        if ends not in times:
            times[ends] = glb.add(np.array([0, (frames - 1) / fps][:min(frames, 2)], "<f4"), "SCALAR", bounds=True)
        clip = {"name": name, "samplers": [], "channels": []}
        for i, p in enumerate(shown_parents):
            above = (pure(outside[i])[None], outside[i][:3, 3], np.linalg.norm(outside[i][:3, 0])) if p < 0 else (new_spin[:, p], new_spot[:, p], size[p])
            q = quaternion(np.broadcast_to(np.swapaxes(above[0], -1, -2) @ new_spin[:, i], (frames, 3, 3))[:, None])[:, 0]
            t = np.einsum("fji,fj->fi", np.broadcast_to(above[0], (frames, 3, 3)), new_spot[:, i] - above[1]) / above[2]
            for path, v, kind in (("rotation", q, "VEC4"), ("translation", t, "VEC3")):
                fixed = np.ptp(v, axis=0).max() < 1e-5
                if path == "translation" and fixed and np.abs(v[0] - offset[i]).max() < 1e-5:
                    continue
                v = v[[0, -1][:min(frames, 2)]] if fixed else v
                clip["samplers"].append({"input": times[ends if fixed else frames], "output": glb.add(v.astype("<f4"), kind), "interpolation": "LINEAR"})
                clip["channels"].append({"sampler": len(clip["samplers"]) - 1, "target": {"node": ids[i], "path": path}})
        d["animations"].append(clip)
    if not d["animations"]:
        del d["animations"]
    glb.save(output)
    print(json.dumps({"bones": len(ids), "clips": clips, "matched": len(matched), "freed": freed, "extra": len(ids) - len(set(on.values()))}, ensure_ascii=False))


def _floats(glb, index):
    a = glb.doc["accessors"][index]
    v = glb.doc["bufferViews"][a["bufferView"]]
    return np.frombuffer(bytes(glb.data), "<f4", a["count"] * 16, v.get("byteOffset", 0) + a.get("byteOffset", 0)).reshape(-1, 4, 4)


if len(sys.argv) > 1:
    studio = sys.argv[1]
    sys.path[:0] = [studio, str(Path(studio) / "scripts")]
    from image_to_3dlab.bone_names import _chunks, _pack, _view, _weights, engine_names, limit_influences
    from kimodo_retarget import map_skintokens_to_soma, matrices_to_quaternions
    from rig_check import Y_UP
    main()
