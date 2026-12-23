"""같은 리깅에서 만든 동작 GLB 여러 개를 하나로 합친다 (클립 여러 개 · Unity/Unreal 이 클립마다 따로 읽는다):
python -c <이 파일> <출력.glb> <이름=동작.glb> [<이름=동작.glb> ...]

첫 파일을 바탕으로 쓰고, 나머지 파일의 애니메이션을 노드 이름으로 짝지어 붙인다. 클립 이름은 주어진 이름으로 바꾼다.
마지막 줄에 {"clips": [...], "skipped": [...]} 를 JSON 으로 적는다.
"""
import json
import struct
import sys


def read(path):
    b = open(path, "rb").read()
    if b[:4] != b"glTF":
        raise SystemExit(f"{path}: not a GLB")
    at, doc, bin_ = 12, None, b""
    while at < len(b):
        size, kind = struct.unpack_from("<II", b, at)
        chunk = b[at + 8:at + 8 + size]
        if kind == 0x4E4F534A:
            doc = json.loads(chunk)
        elif kind == 0x004E4942:
            bin_ = chunk
        at += 8 + size
    return doc, bytearray(bin_)


def write(path, doc, bin_):
    while len(bin_) % 4:
        bin_.append(0)
    doc["buffers"] = [{"byteLength": len(bin_)}]
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    out = struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(text) + 8 + len(bin_))
    out += struct.pack("<II", len(text), 0x4E4F534A) + text + struct.pack("<II", len(bin_), 0x004E4942) + bytes(bin_)
    open(path, "wb").write(out)


def copy_accessor(src_doc, src_bin, i, doc, bin_):
    """src 의 accessor 하나를 데이터와 함께 doc 에 옮기고 새 번호를 돌려준다"""
    a = dict(src_doc["accessors"][i])
    v = src_doc["bufferViews"][a["bufferView"]]
    start = v.get("byteOffset", 0)
    data = src_bin[start:start + v["byteLength"]]
    while len(bin_) % 4:
        bin_.append(0)
    view = {"buffer": 0, "byteOffset": len(bin_), "byteLength": len(data)}
    if "byteStride" in v:
        view["byteStride"] = v["byteStride"]
    bin_.extend(data)
    doc.setdefault("bufferViews", []).append(view)
    a["bufferView"] = len(doc["bufferViews"]) - 1
    doc.setdefault("accessors", []).append(a)
    return len(doc["accessors"]) - 1


def main():
    out, pairs = sys.argv[1], [p.split("=", 1) for p in sys.argv[2:]]
    if not pairs:
        raise SystemExit("no motions to merge")
    doc, bin_ = read(pairs[0][1])
    anims = doc.get("animations", [])
    if not anims:
        raise SystemExit(f"{pairs[0][1]}: no animation")
    for a in anims:
        a["name"] = pairs[0][0] if len(anims) == 1 else f"{pairs[0][0]}_{a.get('name', '')}"
    names = {n.get("name"): i for i, n in enumerate(doc["nodes"])}
    clips, skipped = [a["name"] for a in anims], []
    for name, path in pairs[1:]:
        sdoc, sbin = read(path)
        moved = {}  # 같은 시간 축을 여러 번 옮기지 않는다

        def take(i):
            if i not in moved:
                moved[i] = copy_accessor(sdoc, sbin, i, doc, bin_)
            return moved[i]

        for a in sdoc.get("animations", []):
            samplers, channels, done = [], [], {}
            for ch in a["channels"]:
                node = sdoc["nodes"][ch["target"]["node"]].get("name")
                if node not in names:
                    continue
                s = ch["sampler"]
                if s not in done:
                    sm = dict(a["samplers"][s])
                    sm["input"], sm["output"] = take(sm["input"]), take(sm["output"])
                    samplers.append(sm)
                    done[s] = len(samplers) - 1
                channels.append({"sampler": done[s], "target": {**ch["target"], "node": names[node]}})
            if not channels:
                skipped.append(name)
                continue
            clip = name if name not in clips else f"{name}_{len(clips)}"
            anims.append({"name": clip, "samplers": samplers, "channels": channels})
            clips.append(clip)
    doc["animations"] = anims
    write(out, doc, bin_)
    print(json.dumps({"clips": clips, "skipped": skipped}, ensure_ascii=False))


main()
