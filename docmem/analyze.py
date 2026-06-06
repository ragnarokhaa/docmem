"""文本分析原语：token 估算 + FTS 分词（方案 §6/§10）。

为什么自己分词：schema 里 ``*_fts`` 用的是常规 FTS5 表（非 external-content），
写入路径要在基表逐字原文之外、再存一份「分词后」的可索引形式：
  - 中文：jieba 切词后用空格连接，unicode61 即按空格切出 jieba 词（否则整串 CJK
    会被当作一个 token，"向量召回" 查 "向量" 命中不了）；
  - 英文：原样交给 unicode61（它自带小写化与按空白/标点切分）。
查询侧用同样的切词，保证 MATCH 命中。

token 估算：无需精确 tokenizer；用「英文词/数字串 + 单个 CJK 字」计数近似，
足够用于 chunk 尺寸控制（max_tokens / overlap）。
"""

from __future__ import annotations

import re

#: 一个「token」≈ 一段连续字母数字下划线（英文词/数字），或单个 CJK 字
_CJK = r"㐀-鿿豈-﫿\U00020000-\U0002ffff"
_TOKEN_RE = re.compile(rf"[A-Za-z0-9_]+|[{_CJK}]")
_CJK_RE = re.compile(rf"[{_CJK}]")

#: jieba 懒加载缓存（None=未尝试，False 由 _jieba_failed 表示失败）
_jieba_mod = None
_jieba_failed = False


def _jieba():
    """懒加载 jieba；缺失或失败则返回 None（调用方回退）。"""
    global _jieba_mod, _jieba_failed
    if _jieba_mod is not None or _jieba_failed:
        return _jieba_mod
    try:
        import jieba

        jieba.setLogLevel(60)  # 静音 "Building prefix dict" 日志
        _jieba_mod = jieba
    except Exception:  # pragma: no cover - 仅在未装 jieba 时
        _jieba_failed = True
    return _jieba_mod


def count_tokens(text: str) -> int:
    """近似 token 数：英文词/数字串各 1，CJK 每字 1。"""
    if not text:
        return 0
    return len(_TOKEN_RE.findall(text))


def _segment(text: str, language: str) -> list[str]:
    """按语言切词；中文用 jieba（缺失则回退到「词 + 单字」）。"""
    if language.lower().startswith("en"):
        return _TOKEN_RE.findall(text)
    jb = _jieba()
    if jb is None:
        return _TOKEN_RE.findall(text)
    return [s for s in jb.cut(text, HMM=True) if s.strip()]


def fts_tokenize(text: str, language: str = "zh") -> str:
    """把原文转成 ``*_fts`` 里要存的「分词后」可索引串。

    en：原样返回（交给 unicode61）。zh：jieba 切词后空格连接；无 jieba 时在
    CJK 字之间插空格，至少保证可按字检索。
    """
    text = text or ""
    if not text.strip():
        return ""
    if language.lower().startswith("en"):
        return text
    jb = _jieba()
    if jb is None:
        # 回退：CJK 字两侧补空格，英文/数字保持原样
        return _CJK_RE.sub(lambda m: f" {m.group(0)} ", text)
    return " ".join(s for s in jb.cut(text, HMM=True) if s.strip())


def fts_query(text: str, language: str = "zh") -> str | None:
    """把自然语言查询转成 FTS5 MATCH 表达式（去重词的 OR 连接，带引号转义）。

    返回 None 表示没有可检索的词（调用方应据此返回空结果，避免 MATCH 语法错误）。
    """
    toks = _segment(text or "", language)
    seen: list[str] = []
    for t in toks:
        t = t.strip()
        # 仅保留含可索引 token 字符的词，过滤纯标点/空白
        if t and _TOKEN_RE.search(t) and t not in seen:
            seen.append(t)
    if not seen:
        return None
    # 每个词作为带引号短语（内部双引号转义为两个），OR 连接以最大化召回
    parts = ['"' + t.replace('"', '""') + '"' for t in seen]
    return " OR ".join(parts)


__all__ = ["count_tokens", "fts_tokenize", "fts_query"]
