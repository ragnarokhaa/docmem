"""digest + 行动项测试：跨文档汇总、ref 可下钻、行动项过滤。"""

from __future__ import annotations

import json
import re

from docmem import digest as dig, embed, ingest, store
from docmem.config import Config


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        body = (m.group(1).strip() if m else "")
        head = body.splitlines()[0][:12] if body.strip() else "x"
        return json.dumps([
            {"type": "decision", "content": f"决策关于{head}"},
            {"type": "action_item", "content": f"行动关于{head}", "owner": "李四", "due": "周一"},
            {"type": "risk", "content": f"风险关于{head}"},
        ], ensure_ascii=False)


def _ingest(initialized, tmp_path):
    cfg = Config.load(initialized)
    con = store.open_store(initialized)
    emb = embed.make_embedder(cfg)
    d = tmp_path / "docs"
    d.mkdir()
    (d / "a.md").write_text("# 甲\n\n甲文档内容\n", encoding="utf-8")
    (d / "b.md").write_text("# 乙\n\n乙文档内容\n", encoding="utf-8")
    ingest.ingest_paths(con, initialized, cfg, emb, IngestLLM(), [str(d)])
    return cfg, con


def test_digest_aggregates_cross_doc_with_resolvable_refs(initialized, tmp_path):
    cfg, con = _ingest(initialized, tmp_path)
    try:
        res = dig.digest(con, initialized, cfg, None, scope="all")  # 确定性回退
        assert res.n_docs == 2
        assert res.path.exists()
        md = res.path.read_text("utf-8")
        assert "关键决策" in md and "行动项" in md
        refs = re.findall(r"\[ref:([^\]]+)\]", md)
        assert refs
        assert all(store.drill_down(con, r) is not None for r in refs)
    finally:
        con.close()


def test_action_items_filter(initialized, tmp_path):
    cfg, con = _ingest(initialized, tmp_path)
    try:
        all_ai = store.list_action_items(con)
        assert len(all_ai) >= 2
        assert all(r["owner"] == "李四" for r in all_ai)
        assert len(store.list_action_items(con, owner="李四")) == len(all_ai)
        assert store.list_action_items(con, owner="查无此人") == []
    finally:
        con.close()
