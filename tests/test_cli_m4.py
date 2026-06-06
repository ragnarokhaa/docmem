"""CLI M4 测试：profile / memory / digest / action-items 端到端。"""

from __future__ import annotations

import json
import re

from docmem.cli import main
from docmem.paths import MemoryPaths


class IngestLLM:
    def complete(self, prompt, **k):
        m = re.search(r"<<<\n(.*?)\n>>>", prompt, re.S)
        body = (m.group(1).strip() if m else "")
        head = body.splitlines()[0][:12] if body.strip() else "x"
        return json.dumps([
            {"type": "term", "content": f"术语{head}的定义"},
            {"type": "action_item", "content": f"行动{head}", "owner": "王五", "due": "周三"},
        ], ensure_ascii=False)


def _setup(home, tmp_path, monkeypatch, capsys):
    main(["init", "--home", str(home)])
    monkeypatch.setattr("docmem.cli._build_llm", lambda cfg: IngestLLM())
    d = tmp_path / "docs"
    d.mkdir()
    (d / "a.md").write_text("# 甲\n\n甲文档内容用于抽取\n", encoding="utf-8")
    main(["ingest", str(d), "--home", str(home)])
    capsys.readouterr()


def test_cli_profile_no_llm(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    rc = main(["profile", "--home", str(home), "--no-llm"])
    out = capsys.readouterr().out
    assert rc == 0
    assert "L3 蒸馏" in out and "MEMORY.md" in out


def test_cli_memory_add(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    rc = main(["memory", "add", "user", "--text", "偏好用简洁中文", "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 0 and "L3 手改" in out
    assert "偏好用简洁中文" in MemoryPaths.resolve(str(home)).user_md.read_text("utf-8")


def test_cli_action_items(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    rc = main(["action-items", "--home", str(home)])
    out = capsys.readouterr().out
    assert rc == 0 and "行动项" in out and "王五" in out


def test_cli_digest_no_llm(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    rc = main(["digest", "--home", str(home), "--no-llm", "--range", "all"])
    out = capsys.readouterr().out
    assert rc == 0 and "Digest" in out


def test_cli_doctor_shows_l3_usage(tmp_path, monkeypatch, capsys):
    home = tmp_path / "mem"
    _setup(home, tmp_path, monkeypatch, capsys)
    main(["memory", "add", "memory", "--text", "一条环境约定", "--home", str(home)])
    capsys.readouterr()
    rc = main(["doctor", "--home", str(home), "--no-llm", "--no-embed"])
    out = capsys.readouterr().out
    assert "L3 冻结顶层用量" in out and "MEMORY.md" in out
    assert rc == 0
