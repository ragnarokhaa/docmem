"""recall 测试（§9 召回评测 + 冲突标注）：RRF、keyword/hybrid/auto、冲突。

说明：离线用 HashEmbedder（按词/整段 token，无语义泛化），故构造**英文/共享词**输入。
真正的语义 recall@k 增益需真实 e5/bge-m3；这里验证两段式机制与融合正确性。
"""

from __future__ import annotations

import json
import re

from docmem import embed, ingest, recall as rec, store
from docmem.config import Config


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        body = (m.group(1).strip() if m else "")
        line = body.splitlines()[-1] if body.strip() else "x"
        return json.dumps([{"type": "fact", "content": line}], ensure_ascii=False)


def _ingest(initialized, tmp_path, files):
    cfg = Config.load(initialized)
    con = store.open_store(initialized)
    emb = embed.make_embedder(cfg)
    d = tmp_path / "docs"
    d.mkdir()
    for name, text in files.items():
        (d / name).write_text(text, encoding="utf-8")
    ingest.ingest_paths(con, initialized, cfg, emb, IngestLLM(), [str(d)])
    return cfg, con, emb


def test_rrf_fuse_ranks_common_items_higher():
    scores = rec.rrf_fuse([["a", "b", "c"], ["b", "a", "d"]], rrf_k=60)
    assert scores["a"] > scores["c"]
    assert scores["b"] > scores["d"]
    assert abs(scores["a"] - scores["b"]) < 1e-9   # 对称


def test_keyword_hits_exact_term(initialized, tmp_path):
    cfg, con, emb = _ingest(initialized, tmp_path, {
        "a.md": "# A\n\nthe project uses sqlite for storage\n",
        "b.md": "# B\n\nthe deadline is friday\n",
    })
    try:
        r = rec.recall(con, emb, cfg, "sqlite", strategy="keyword")
        assert r.strategy_used == "keyword"
        assert any("sqlite" in h.atom["content"] for h in r.hits)
    finally:
        con.close()


def test_auto_escalates_to_hybrid_when_few_keyword_hits(initialized, tmp_path):
    cfg, con, emb = _ingest(initialized, tmp_path, {
        "a.md": "# A\n\nthe project uses sqlite for storage\n",
        "b.md": "# B\n\nthe deadline is friday\n",
    })
    try:
        r = rec.recall(con, emb, cfg, "sqlite", strategy="auto")  # 默认 k=5，仅 1 条含 sqlite
        assert r.strategy_used == "hybrid"
        assert r.hits
    finally:
        con.close()


def test_auto_stays_keyword_when_enough_hits(initialized, tmp_path):
    files = {f"d{i}.md": f"# D{i}\n\nrelease note {i} about sqlite engine\n" for i in range(6)}
    cfg, con, emb = _ingest(initialized, tmp_path, files)
    try:
        r = rec.recall(con, emb, cfg, "sqlite", strategy="auto", k=3)
        assert r.strategy_used == "keyword"   # 6 条都含 sqlite，关键词足够
        assert len(r.hits) == 3
    finally:
        con.close()


def test_hybrid_does_not_lose_keyword_hits(initialized, tmp_path):
    cfg, con, emb = _ingest(initialized, tmp_path, {
        "a.md": "# A\n\nthe project uses sqlite for storage\n",
        "b.md": "# B\n\nthe deadline is friday\n",
    })
    try:
        kw = rec.recall(con, emb, cfg, "sqlite storage", strategy="keyword", k=5)
        hy = rec.recall(con, emb, cfg, "sqlite storage", strategy="hybrid", k=5)
        kw_ids = {h.atom["atom_id"] for h in kw.hits}
        hy_ids = {h.atom["atom_id"] for h in hy.hits}
        assert kw_ids and kw_ids <= hy_ids
    finally:
        con.close()


def test_recall_no_match_empty(initialized, tmp_path):
    cfg, con, emb = _ingest(initialized, tmp_path, {"a.md": "# A\n\nsqlite storage\n"})
    try:
        assert rec.recall(con, emb, cfg, "zzzznomatchxyz", strategy="keyword").hits == []
    finally:
        con.close()


def test_conflict_flag_surfaced_and_cross_doc_detected(initialized, tmp_path):
    cfg, con, emb = _ingest(initialized, tmp_path, {
        "v1.md": "# V1\n\nthe release date is friday\n",
        "v2.md": "# V2\n\nthe release date is not friday\n",
    })
    try:
        v2 = next(a for a in store.list_atoms(con, limit=99) if a["doc_id"].startswith("v2"))
        assert v2["status"] == "conflict"          # ingest 治理时已打标

        r = rec.recall(con, emb, cfg, "release date friday", strategy="hybrid")
        assert any(h.conflict for h in r.hits)      # 命中里标注了冲突
        assert r.conflicts                          # 跨文档矛盾对被检出
        a, b, _note = r.conflicts[0]
        assert store.get_atom(con, a)["doc_id"] != store.get_atom(con, b)["doc_id"]
    finally:
        con.close()
