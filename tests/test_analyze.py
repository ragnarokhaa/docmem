"""analyze 测试：token 计数 + FTS 分词 + 查询表达式。"""

from __future__ import annotations

from docmem import analyze as A


def test_count_tokens_mixed():
    assert A.count_tokens("hello world") == 2
    assert A.count_tokens("向量召回") == 4          # 每个 CJK 字算 1
    assert A.count_tokens("docmem 系统 v2") == 4    # docmem / 系 / 统 / v2
    assert A.count_tokens("") == 0


def test_fts_tokenize_zh_segments_with_spaces():
    out = A.fts_tokenize("向量召回与去重", "zh")
    assert " " in out                      # jieba 切词后空格连接
    assert "向量" in out.split()


def test_fts_tokenize_en_passthrough():
    assert A.fts_tokenize("Hello World", "en") == "Hello World"


def test_fts_tokenize_empty():
    assert A.fts_tokenize("", "zh") == ""


def test_fts_query_or_quoted_phrases():
    q = A.fts_query("向量 召回", "zh")
    assert q is not None
    assert " OR " in q
    assert q.count('"') >= 4               # 每个词带引号


def test_fts_query_empty_and_punct_returns_none():
    assert A.fts_query("   ", "zh") is None
    assert A.fts_query("，。！", "zh") is None
