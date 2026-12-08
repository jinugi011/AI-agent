"""RAG 검색 평가 (골든 데이터셋): 질문마다 정답 파일이 상위 몇 위 안에 나오는지 측정한다.
Rust 서버(yang-server)의 /api/context 를 HTTP 로 부른다 (n-gram 색인 · Phase 4).

    python3 eval/rag_eval.py gEHS                 # eval/golden/gEHS.jsonl → 프로젝트 gehs
    python3 eval/rag_eval.py gEHS --no-expand     # 검색어 확장 끄고 비교
    python3 eval/rag_eval.py gEHS --no-llm        # 용어집만 쓰고 LLM 확장 끔
    python3 eval/rag_eval.py gEHS --top 8 --url http://127.0.0.1:8010

골든 파일 (한 줄에 하나): {"q": "작업 허가서 목록 카드에 번호 표시", "expect": ["ptw_list_screen.dart"]}
"""
from __future__ import annotations

import argparse
import json
import re
import time
import urllib.request
from pathlib import Path


def slug(name: str) -> str:
    return (re.sub(r"[^a-zA-Z0-9_-]+", "-", name.strip()).strip("-").lower()[:48]) or "project"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("--file")
    ap.add_argument("--top", type=int, default=6)
    ap.add_argument("--no-expand", action="store_true")
    ap.add_argument("--no-llm", action="store_true", help="용어집만 쓰고 LLM 검색어 확장은 끔")
    ap.add_argument("--url", default="http://127.0.0.1:8010")
    ap.add_argument("-q", "--quiet", action="store_true")
    a = ap.parse_args()
    path = Path(a.file) if a.file else Path(__file__).parent / "golden" / f"{a.project}.jsonl"
    cases = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip() and not l.startswith("//")]
    project = slug(a.project)
    hit1 = hitk = 0
    mrr = 0.0
    t0 = time.time()
    for c in cases:
        body = json.dumps({"query": c["q"], "project": project, "top_k": a.top, "no_expand": a.no_expand, "no_llm_expand": a.no_llm}).encode()
        req = urllib.request.Request(f"{a.url}/api/context", data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=120) as r:
            hits = json.load(r)["hits"]
        rank = next((i + 1 for i, h in enumerate(hits) if any(e in h["source"] for e in c["expect"])), None)
        hit1 += rank == 1
        hitk += rank is not None
        mrr += 1 / rank if rank else 0
        if not a.quiet:
            mark = f"{rank}위" if rank else "✗"
            print(f"{mark:>4}  {c['q'][:50]:<50}  → {', '.join(h['source'].split('/')[-1] for h in hits[:3])}")
    n = max(1, len(cases))
    dt = time.time() - t0
    mode = "끔" if a.no_expand else ("용어집만" if a.no_llm else "용어집+LLM")
    print(f"{a.project}: {len(cases)}문항 · hit@1 {hit1 / n:.0%} · hit@{a.top} {hitk / n:.0%} · MRR {mrr / n:.2f} · "
          f"확장 {mode} · {dt:.2f}s ({dt / n * 1000:.0f}ms/문항)")


if __name__ == "__main__":
    main()
