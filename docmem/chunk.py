"""结构感知切分（方案 §5.1 步骤2 / §5.2）。

优先按 markdown ``#`` 标题分节（pdf/docx/pptx 在解析期已把标题/页统一成 ``#``）；
任一节超过 ``max_tokens`` 时，在其内部按「段落 → 句子 → 硬字符」逐级回退，做带
``overlap`` 的滑窗切分。

不变量：``chunk.text`` 始终是原文的逐字切片，保住 L0 可下钻。说明：
  - 未超限的小节整体落为一个 chunk，**逐字保留**原始空白；
  - 仅超长节才会被重组（段落以 ``\\n\\n`` 连接、相邻窗口 overlap 共享段落）——
    这是对超长节的受控规范化，每个 chunk 仍是来源内容的忠实片段。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .analyze import count_tokens
from .config import ChunkConfig

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_PARA_SPLIT = re.compile(r"\n\s*\n")
_SENT_SPLIT = re.compile(r"(?<=[。！？!?\.;；\n])")


@dataclass
class Chunk:
    ord: int
    text: str
    token_len: int
    heading: str = ""   # 所属小节标题（调试 / 画布 / ref 头注用）


def chunk_document(text: str, cfg: ChunkConfig) -> list[Chunk]:
    """把整篇文本切成有序 chunk 列表。"""
    text = text or ""
    if not text.strip():
        return []

    sections = _split_by_headings(text) if cfg.mode == "structure" else [("", text)]
    max_tok = max(int(cfg.max_tokens), 64)
    overlap = max(min(int(cfg.overlap), max_tok // 2), 0)

    chunks: list[Chunk] = []
    for heading, body in sections:
        body = body.strip("\n")
        if not body.strip():
            continue
        if count_tokens(body) <= max_tok:
            chunks.append(Chunk(0, body, count_tokens(body), heading))
        else:
            for piece in _window_split(body, max_tok, overlap):
                if piece.strip():
                    chunks.append(Chunk(0, piece, count_tokens(piece), heading))

    if not chunks:  # 极端：整篇只有标题等
        body = text.strip()
        chunks = [Chunk(0, body, count_tokens(body), "")]

    for i, c in enumerate(chunks):
        c.ord = i
    return chunks


def _split_by_headings(text: str) -> list[tuple[str, str]]:
    """按标题行切分；标题行计入本节正文（逐字、可下钻）。返回 (heading, body)。"""
    sections: list[tuple[str, str]] = []
    cur_head = ""
    cur: list[str] = []

    def flush() -> None:
        if cur:
            sections.append((cur_head, "\n".join(cur)))

    for ln in text.split("\n"):
        m = _HEADING_RE.match(ln)
        if m:
            flush()
            cur_head = m.group(2).strip()
            cur = [ln]
        else:
            cur.append(ln)
    flush()
    return sections or [("", text)]


def _window_split(body: str, max_tok: int, overlap: int) -> list[str]:
    """把超长节按 token 滑窗切分（带 overlap）。"""
    units = _atomic_units(body, max_tok)
    if not units:
        return []
    windows: list[str] = []
    cur: list[str] = []
    cur_tok = 0
    for u in units:
        ut = count_tokens(u)
        if cur and cur_tok + ut > max_tok:
            windows.append("\n\n".join(cur))
            cur, cur_tok = _carry_overlap(cur, overlap)
        cur.append(u)
        cur_tok += ut
    if cur:
        windows.append("\n\n".join(cur))
    return windows


def _carry_overlap(cur: list[str], overlap: int) -> tuple[list[str], int]:
    """从已落窗口尾部回带若干 unit，累计 token 达到 overlap 即止。"""
    if overlap <= 0:
        return [], 0
    back: list[str] = []
    bt = 0
    for prev in reversed(cur):
        back.insert(0, prev)
        bt += count_tokens(prev)
        if bt >= overlap:
            break
    return back, bt


def _atomic_units(body: str, max_tok: int) -> list[str]:
    """把正文拆成「每个 ≤ max_tok」的最小单元：段落 → 句子 → 硬字符。"""
    units: list[str] = []
    for para in _PARA_SPLIT.split(body):
        if not para.strip():
            continue
        if count_tokens(para) <= max_tok:
            units.append(para)
            continue
        buf = ""
        for sent in _SENT_SPLIT.split(para):
            if not sent:
                continue
            if count_tokens(buf + sent) <= max_tok:
                buf += sent
            else:
                if buf:
                    units.append(buf)
                if count_tokens(sent) <= max_tok:
                    buf = sent
                else:
                    units.extend(_hard_pieces(sent, max_tok))
                    buf = ""
        if buf:
            units.append(buf)
    return units


def _hard_pieces(s: str, max_tok: int) -> list[str]:
    """最后兜底：按字符窗口硬切（CJK 1 字≈1 token，故 ≤max_tok 字符必不超预算）。"""
    size = max(max_tok, 1)
    return [s[i:i + size] for i in range(0, len(s), size)]


__all__ = ["Chunk", "chunk_document"]
