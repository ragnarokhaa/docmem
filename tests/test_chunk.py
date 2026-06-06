"""chunk 测试：结构分节、超长 token 窗口 + overlap、逐字保留。"""

from __future__ import annotations

from docmem.chunk import chunk_document
from docmem.config import ChunkConfig


def test_structure_splits_by_headings():
    text = "# A\n\n内容甲。\n\n# B\n\n内容乙。\n"
    chunks = chunk_document(text, ChunkConfig(mode="structure", max_tokens=800, overlap=100))
    assert len(chunks) == 2
    assert chunks[0].text.startswith("# A")
    assert "内容甲" in chunks[0].text
    assert chunks[1].heading == "B"
    assert [c.ord for c in chunks] == [0, 1]


def test_verbatim_small_section_preserved():
    text = "# 标题\n\n逐字保留的原文，包含  双空格 与标点。"
    chunks = chunk_document(text, ChunkConfig(max_tokens=800, overlap=100))
    assert len(chunks) == 1
    assert "逐字保留的原文，包含  双空格 与标点。" in chunks[0].text


def test_long_section_token_window_with_overlap():
    paras = "\n\n".join(f"第{i}段内容包含若干汉字用于占据 token 预算空间。" for i in range(40))
    text = "# 大节\n\n" + paras
    chunks = chunk_document(text, ChunkConfig(mode="structure", max_tokens=60, overlap=15))
    assert len(chunks) >= 2
    # 每个窗口不显著超过 max_tokens
    assert all(c.token_len <= 2 * 60 for c in chunks)
    # overlap：相邻窗口共享至少一个段落单元
    u0 = set(chunks[0].text.split("\n\n"))
    u1 = set(chunks[1].text.split("\n\n"))
    assert u0 & u1


def test_token_mode_no_headings():
    text = "没有任何标题的纯文本。" * 3
    chunks = chunk_document(text, ChunkConfig(mode="token", max_tokens=800, overlap=0))
    assert len(chunks) == 1
    assert chunks[0].heading == ""


def test_empty_text_returns_no_chunks():
    assert chunk_document("   ", ChunkConfig()) == []
