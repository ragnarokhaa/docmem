"""CLI summarize + drill-down 测试：端到端、ref 校验打印、模糊匹配、错误路径。"""

from __future__ import annotations

import json
import re

from docmem.cli import main
from docmem.paths import MemoryPaths


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        head = (m.group(1).strip().splitlines()[0][:14] if m and m.group(1).strip() else "x")
        return json.dumps([{"type": "decision", "content": f"决策关于{head}"}], ensure_ascii=False)


class SummLLM:
    def complete(self, prompt, **k):
        ids = re.findall(r"\[([^\]]+#a\d+)\]", prompt)
        return json.dumps({"decisions": [{"text": "关键决策摘要", "refs": ids[:1]}]}, ensure_ascii=False)


def _init_and_ingest(home, tmp_path, monkeypatch, capsys):
    main(["init", "--home", str(home)])
    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: IngestLLM())
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "a.md").write_text("# 标题\n\n一些用于抽取的内容。\n", encoding="utf-8")
    main(["ingest", str(docs), "--home", str(home)])
    capsys.readouterr()


def test_cli_summarize_then_drill(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _init_and_ingest(home, tmp_path, monkeypatch, capsys)

    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: SummLLM())
    rc = main(["summarize", "a.md", "--home", str(home)])   # 用 path 模糊匹配 doc
    out = capsys.readouterr().out
    assert rc == 0
    assert "每条都带可解析 ref" in out
    assert "Mermaid 画布" in out

    paths = MemoryPaths.resolve(str(home))
    scen = list(paths.scenarios_dir.glob("*.md"))
    assert scen
    refs = re.findall(r"\[ref:([^\]]+)\]", scen[0].read_text("utf-8"))
    assert refs

    ref = refs[0].split()[0]
    rc2 = main(["drill-down", ref, "--home", str(home)])
    out2 = capsys.readouterr().out
    assert rc2 == 0
    assert "L0 原文" in out2


def test_cli_summarize_no_llm_fallback(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _init_and_ingest(home, tmp_path, monkeypatch, capsys)
    rc = main(["summarize", "a.md", "--home", str(home), "--no-llm"])
    out = capsys.readouterr().out
    assert rc == 0
    assert "回退" in out
    assert "每条都带可解析 ref" in out


def test_cli_drill_unknown_ref(tmp_path, capsys):
    home = tmp_path / "mem"
    main(["init", "--home", str(home)])
    capsys.readouterr()
    rc = main(["drill-down", "nonexistent#c9999", "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 1
    assert "未找到" in out
