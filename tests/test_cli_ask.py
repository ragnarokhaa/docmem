"""CLI recall + ask 测试：端到端（patch LLM），来源与 ref 打印，错误路径。"""

from __future__ import annotations

import json
import re

from docmem.cli import main


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        body = (m.group(1).strip() if m else "")
        line = body.splitlines()[-1] if body.strip() else "x"
        return json.dumps([{"type": "fact", "content": line}], ensure_ascii=False)


class AskLLM:
    def complete(self, prompt, *, system=None, **k):
        ids = re.findall(r"\[([^\]]+#a\d+)\]", prompt)
        ref = ids[0] if ids else "none"
        return f"根据记忆，使用的存储是 SQLite [ref:{ref}]"


def _setup(home, tmp_path, monkeypatch, capsys):
    main(["init", "--home", str(home)])
    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: IngestLLM())
    d = tmp_path / "docs"
    d.mkdir()
    (d / "a.md").write_text("# A\n\nthe project uses sqlite for storage\n", encoding="utf-8")
    main(["ingest", str(d), "--home", str(home)])
    capsys.readouterr()


def test_cli_recall(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    rc = main(["recall", "sqlite", "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 0
    assert "召回" in out
    assert "sqlite" in out


def test_cli_ask_answers_with_ref(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: AskLLM())
    rc = main(["ask", "what storage is used", "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 0
    assert "回答" in out
    assert "来源" in out
    assert "ref:" in out


def test_cli_recall_requires_init(tmp_path, capsys):
    rc = main(["recall", "x", "--home", str(tmp_path / "noexist")])
    out = capsys.readouterr().out
    assert rc == 1
    assert "未初始化" in out
