"""ingest 端到端测试（§8 验收 + §9 幂等/下钻）。

假 LLM 按每个 chunk 的首行产出 1 条原子，保证不同 chunk 内容不同（不被去重）。
全程离线：hash 向量后端（conftest 注入）+ 假 LLM。
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from docmem import embed, ingest, store
from docmem.analyze import fts_query
from docmem.config import Config


class FakeLLM:
    def complete(self, prompt, *, system=None, max_tokens=None, temperature=None, prefill=None):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        body = (m.group(1).strip() if m else "")
        head = body.splitlines()[0][:20] if body else "空"
        arr = [{"type": "fact", "content": f"要点：{head}", "salience": 0.7}]
        return json.dumps(arr, ensure_ascii=False)  # 完整 JSON 数组（含括号）


def _ctx(home):
    cfg = Config.load(home)
    return cfg, store.open_store(home), embed.make_embedder(cfg)


def _make_docs(tmp_path) -> Path:
    d = tmp_path / "docs"
    d.mkdir()
    (d / "design.md").write_text(
        "# 设计\n\n采用 SQLite 与 sqlite-vec。\n\n## 召回\n\n两段式召回：先 FTS5 再混合 RRF。\n",
        encoding="utf-8",
    )
    (d / "plan.txt").write_text("里程碑 M1 实现 L0 与 L1 两层。\n", encoding="utf-8")
    return d


def test_ingest_atoms_queryable(initialized, tmp_path):
    cfg, con, emb = _ctx(initialized)
    try:
        d = _make_docs(tmp_path)
        rep = ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(d)])
        assert rep.total_atoms >= 2
        assert store.count_atoms(con) == rep.total_atoms
        hits = store.search_atoms(con, fts_query("召回", cfg.ingest.bm25_language))
        assert any("召回" in h["content"] for h in hits)
    finally:
        con.close()


def test_drill_down_roundtrip_invariant(initialized, tmp_path):
    """核心不变量：每条 atom 的 source_ref 必能下钻到存在的 L0 chunk 原文。"""
    cfg, con, emb = _ctx(initialized)
    try:
        ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(_make_docs(tmp_path))])
        atoms = store.list_atoms(con, limit=999)
        assert atoms
        for a in atoms:
            ch = store.drill_down(con, a["source_ref"])
            assert ch is not None, a["source_ref"]
            assert ch["chunk_id"] == a["chunk_id"]
            assert (ch["text"] or "").strip()
            assert Path(ch["ref_path"]).exists()   # refs/*.md 也在盘上
    finally:
        con.close()


def test_ingest_idempotent_no_dup(initialized, tmp_path):
    cfg, con, emb = _ctx(initialized)
    try:
        d = _make_docs(tmp_path)
        ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(d)])
        n1 = store.count_atoms(con)
        rep2 = ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(d)])
        assert all(doc.status == "skipped" for doc in rep2.docs)
        assert store.count_atoms(con) == n1
    finally:
        con.close()


def test_reingest_on_content_change(initialized, tmp_path):
    cfg, con, emb = _ctx(initialized)
    try:
        d = tmp_path / "docs"
        d.mkdir()
        f = d / "a.md"
        f.write_text("# 甲\n\n原始内容。\n", encoding="utf-8")
        ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(f)])
        doc_id = ingest.make_doc_id(f)

        f.write_text("# 甲\n\n全新内容更丰富。\n\n## 乙\n\n第二节内容在此。\n", encoding="utf-8")
        rep = ingest.ingest_paths(con, initialized, cfg, emb, FakeLLM(), [str(f)])
        assert rep.docs[0].status == "reingested"
        nch = con.execute("SELECT COUNT(*) FROM chunks WHERE doc_id=?", (doc_id,)).fetchone()[0]
        assert nch >= 2
        # 旧 chunk 已被级联清理：所有现存 chunk 都属于该 doc 的新版本
        assert con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] == nch
    finally:
        con.close()


def test_no_llm_builds_l0_only(initialized, tmp_path):
    cfg, con, emb = _ctx(initialized)
    try:
        rep = ingest.ingest_paths(con, initialized, cfg, emb, None, [str(_make_docs(tmp_path))])
        assert rep.total_atoms == 0
        assert rep.total_chunks >= 2
        assert con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] >= 2
    finally:
        con.close()
