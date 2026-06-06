"""summarize 测试（§8 M2 验收 + §9 下钻往返）：每条带可解析 ref、画布含 ref、回退、兜底。"""

from __future__ import annotations

import json
import re

import pytest

from docmem import embed, ingest, store, summarize as summ
from docmem.config import Config
from docmem.errors import SummarizeError


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        head = (m.group(1).strip().splitlines()[0][:14] if m and m.group(1).strip() else "x")
        return json.dumps(
            [{"type": "decision", "content": f"决策关于{head}"},
             {"type": "risk", "content": f"风险关于{head}"}],
            ensure_ascii=False,
        )


class SummLLM:
    """引用 prompt 菜单里真实出现的 atom_id。"""

    def complete(self, prompt, **k):
        ids = re.findall(r"\[([^\]]+#a\d+)\]", prompt)
        obj = {
            "tldr": [{"text": "文档概述", "refs": ids[:1]}],
            "decisions": [{"text": "关键决策摘要", "refs": ids[:1]}],
            "risks_questions": [{"text": "风险摘要", "refs": ids[1:2]}],
        }
        return json.dumps(obj, ensure_ascii=False)


class HallucinateLLM:
    """故意引用不存在的 id，验证 token 重叠兜底仍保证 ref 可解析。"""

    def complete(self, prompt, **k):
        return json.dumps({"decisions": [{"text": "决策内容某项", "refs": ["不存在#a9999"]}]},
                          ensure_ascii=False)


def _setup(initialized, tmp_path):
    cfg = Config.load(initialized)
    con = store.open_store(initialized)
    emb = embed.make_embedder(cfg)
    d = tmp_path / "docs"
    d.mkdir()
    (d / "a.md").write_text("# 决策\n\n第一节内容。\n\n## 风险\n\n第二节内容。\n", encoding="utf-8")
    ingest.ingest_paths(con, initialized, cfg, emb, IngestLLM(), [str(d)])
    return cfg, con, ingest.make_doc_id(d / "a.md")


def test_summary_every_bullet_has_resolvable_ref(initialized, tmp_path):
    cfg, con, doc_id = _setup(initialized, tmp_path)
    try:
        res = summ.summarize_document(con, initialized, cfg, SummLLM(), doc_id)
        md = res.scenario_path.read_text("utf-8")
        n, with_ref, unresolved = summ.validate(con, md)
        assert n > 0
        assert with_ref == n            # 每条 bullet 都带 ref
        assert unresolved == []         # 每个 ref 都能 drill 回 L0
        assert res.scenario_path.exists()
        assert not res.used_fallback
    finally:
        con.close()


def test_canvas_contains_resolvable_refs(initialized, tmp_path):
    cfg, con, doc_id = _setup(initialized, tmp_path)
    try:
        res = summ.summarize_document(con, initialized, cfg, SummLLM(), doc_id)
        canvas = res.canvas_path.read_text("utf-8")
        assert "graph TD" in canvas
        refs = set(re.findall(r"([0-9A-Za-z\-]+#[ac]\d+)", canvas))
        assert refs
        assert all(store.drill_down(con, r) is not None for r in refs)
    finally:
        con.close()


def test_fallback_when_no_llm(initialized, tmp_path):
    cfg, con, doc_id = _setup(initialized, tmp_path)
    try:
        res = summ.summarize_document(con, initialized, cfg, None, doc_id)
        n, with_ref, unresolved = summ.validate(con, res.scenario_path.read_text("utf-8"))
        assert res.used_fallback
        assert n > 0 and with_ref == n and unresolved == []
    finally:
        con.close()


def test_hallucinated_ref_repaired_by_overlap(initialized, tmp_path):
    cfg, con, doc_id = _setup(initialized, tmp_path)
    try:
        res = summ.summarize_document(con, initialized, cfg, HallucinateLLM(), doc_id)
        n, with_ref, unresolved = summ.validate(con, res.scenario_path.read_text("utf-8"))
        assert n > 0 and with_ref == n and unresolved == []   # 假 id 被兜底替换为可解析 ref
    finally:
        con.close()


def test_summarize_unknown_doc_raises(initialized):
    con = store.open_store(initialized)
    try:
        with pytest.raises(SummarizeError):
            summ.summarize_document(con, initialized, Config.load(initialized), None, "no-such-doc")
    finally:
        con.close()
