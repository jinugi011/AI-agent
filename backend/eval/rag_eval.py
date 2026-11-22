"""RAG 검색 평가 (골든 데이터셋): 질문마다 정답 파일이 상위 몇 위 안에 나오는지 측정한다.

    cd backend && .venv/bin/python eval/rag_eval.py gEHS_Mobile           # eval/golden/gEHS_Mobile.jsonl
    .venv/bin/python eval/rag_eval.py gEHS_Mobile --no-rerank             # 리랭커 끄고 비교
    .venv/bin/python eval/rag_eval.py gEHS_Mobile --top 8

골든 파일 (한 줄에 하나): {"q": "작업 허가서 목록 카드에 번호 표시", "expect": ["ptw_list_screen.dart"]}
  expect 는 정답 파일 경로의 일부 (여럿이면 하나만 맞아도 정답). 실무에서 자주 하는 요청 20~30개를 적어 두고,
  임베딩·청킹·리랭커를 바꿀 때마다 돌려 숫자로 비교한다.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings  # noqa: E402
from app.repo_manager import slugify  # noqa: E402
from app.vector_store import CodeVectorStore  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("--file", help="골든 파일 (기본 eval/golden/<project>.jsonl)")
    ap.add_argument("--top", type=int, default=6)
    ap.add_argument("--no-rerank", action="store_true")
    a = ap.parse_args()
    path = Path(a.file) if a.file else Path(__file__).parent / "golden" / f"{a.project}.jsonl"
    cases = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip() and not l.startswith("//")]
    if a.no_rerank:
        settings.reranker_model = ""
    store = CodeVectorStore()
    project = slugify(a.project)
    hit1 = hitk = 0
    mrr = 0.0
    t0 = time.time()
    for c in cases:
        hits = store.search(c["q"], top_k=a.top, project=project)
        rank = next((i + 1 for i, h in enumerate(hits) if any(e in h["source"] for e in c["expect"])), None)
        hit1 += rank == 1
        hitk += rank is not None
        mrr += 1 / rank if rank else 0
        mark = f"{rank}위" if rank else "✗"
        print(f"{mark:>4}  {c['q'][:50]:<50}  → {', '.join(h['source'] for h in hits[:3])}")
    n = max(1, len(cases))
    print(f"\n{len(cases)}문항 · hit@1 {hit1 / n:.0%} · hit@{a.top} {hitk / n:.0%} · MRR {mrr / n:.2f} · "
          f"리랭커 {'끔' if a.no_rerank else settings.reranker_model} · {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
