"""CLI ingest 测试：init→ingest 端到端，下钻演示打印，错误路径。

patch ``docmem.cli._build_llm`` 注入假 LLM，避免真实网络/密钥。
"""

from __future__ import annotations

import json
import re

from docmem import store
from docmem.cli import main
from docmem.paths import MemoryPaths


class FakeLLM:
    def complete(self, prompt, *, system=None, max_tokens=None, temperature=None, prefill=None):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        head = (m.group(1).strip().splitlines()[0][:16] if m and m.group(1).strip() else "空")
        return json.dumps([{"type": "fact", "content": f"要点 {head}"}], ensure_ascii=False)


def test_cli_ingest_end_to_end(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    assert main(["init", "--home", str(home)]) == 0
    capsys.readouterr()  # 清空 init 输出

    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: FakeLLM())
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "a.md").write_text("# 标题\n\n正文内容用于抽取原子。\n", encoding="utf-8")

    rc = main(["ingest", str(docs), "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 0
    assert "Ingest 结果" in out
    assert "下钻验证" in out
    assert "取回来源 chunk 原文" in out

    paths = MemoryPaths.resolve(str(home))
    con = store.open_store(paths)
    try:
        atoms = store.list_atoms(con, limit=9)
        assert atoms
        assert store.drill_down(con, atoms[0]["source_ref"]) is not None
    finally:
        con.close()


def test_cli_ingest_requires_init(tmp_path, capsys):
    rc = main(["ingest", str(tmp_path), "--home", str(tmp_path / "noexist")])
    out = capsys.readouterr().out
    assert rc == 1
    assert "未初始化" in out


def test_cli_ingest_no_llm_l0_only(tmp_path, capsys):
    home = tmp_path / "mem"
    main(["init", "--home", str(home)])
    capsys.readouterr()
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "a.md").write_text("# t\n\n一些内容。\n", encoding="utf-8")

    rc = main(["ingest", str(docs), "--home", str(home), "--no-llm"])
    out = capsys.readouterr().out
    assert rc == 0
    assert "no-llm" in out.lower() or "仅" in out
    # L0 已建但无原子
    paths = MemoryPaths.resolve(str(home))
    con = store.open_store(paths)
    try:
        assert con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] >= 1
        assert store.count_atoms(con) == 0
    finally:
        con.close()
