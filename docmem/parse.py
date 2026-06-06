"""多格式文档解析 → 纯文本（方案 §5.1 步骤1 / §6）。

md/txt 直读；pdf 用 pdfplumber；docx 用 python-docx；pptx 用 python-pptx。
解析库**懒加载**：缺某个库只影响对应格式，md/txt 永远可用；失败抛 :class:`ParseError`。

统一策略：把 docx 的标题样式、pptx 的每页标题都转写成 markdown ``#`` 标题，
让下游 :mod:`docmem.chunk` 的「结构感知切分」对所有格式一视同仁。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from .errors import ParseError

#: 支持的扩展名（小写）
SUPPORTED_EXTS = frozenset({".md", ".markdown", ".txt", ".text", ".pdf", ".docx", ".pptx"})

_HEADING_RE = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$", re.MULTILINE)


@dataclass
class ParsedDoc:
    path: Path
    ext: str
    title: str
    text: str


def is_supported(path: str | Path) -> bool:
    return Path(path).suffix.lower() in SUPPORTED_EXTS


def parse_file(path: str | Path) -> ParsedDoc:
    """解析单个文件 → :class:`ParsedDoc`。不支持/空文本/损坏均抛 ParseError。"""
    p = Path(path)
    if not p.exists() or not p.is_file():
        raise ParseError(f"文件不存在或不是文件：{p}")
    ext = p.suffix.lower()

    if ext in (".md", ".markdown"):
        text = _read_text(p)
        title = _md_title(text) or p.stem
    elif ext in (".txt", ".text"):
        text = _read_text(p)
        title = _first_nonempty_line(text) or p.stem
    elif ext == ".pdf":
        text = _parse_pdf(p)
        title = p.stem
    elif ext == ".docx":
        text, title = _parse_docx(p)
    elif ext == ".pptx":
        text, title = _parse_pptx(p)
    else:
        raise ParseError(
            f"不支持的格式：{ext}（支持 {', '.join(sorted(SUPPORTED_EXTS))}）"
        )

    text = _normalize_newlines(text)
    if not text.strip():
        raise ParseError(f"解析得到空文本：{p}")
    title = (title or p.stem).strip()[:200] or p.stem
    return ParsedDoc(path=p, ext=ext, title=title, text=text)


# --------------------------------------------------------------------------- #
# 纯文本 / markdown
# --------------------------------------------------------------------------- #
def _read_text(p: Path) -> str:
    for enc in ("utf-8", "utf-8-sig", "gb18030", "latin-1"):
        try:
            return p.read_text(encoding=enc)
        except UnicodeDecodeError:
            continue
    return p.read_bytes().decode("utf-8", errors="replace")


def _normalize_newlines(s: str) -> str:
    return s.replace("\r\n", "\n").replace("\r", "\n")


def _first_nonempty_line(text: str) -> str:
    for ln in text.splitlines():
        if ln.strip():
            return ln.strip()
    return ""


def _md_title(text: str) -> str:
    m = _HEADING_RE.search(text)
    if m:
        return m.group(2).strip()
    return _first_nonempty_line(text)


# --------------------------------------------------------------------------- #
# PDF（pdfplumber，懒加载）
# --------------------------------------------------------------------------- #
def _parse_pdf(p: Path) -> str:
    try:
        import pdfplumber
    except ImportError as e:  # pragma: no cover - 仅在未装时
        raise ParseError("解析 PDF 需要 pdfplumber：`uv add pdfplumber`") from e
    try:
        pages: list[str] = []
        with pdfplumber.open(str(p)) as pdf:
            for page in pdf.pages:
                pages.append(page.extract_text() or "")
        return "\n\n".join(pages)
    except Exception as e:
        raise ParseError(f"PDF 解析失败（{p.name}）：{e}") from e


# --------------------------------------------------------------------------- #
# DOCX（python-docx，懒加载）
# --------------------------------------------------------------------------- #
def _heading_level(style_name: str) -> int:
    m = re.search(r"(\d+)", style_name)
    lvl = int(m.group(1)) if m else 1
    return min(max(lvl, 1), 6)


def _parse_docx(p: Path) -> tuple[str, str]:
    try:
        import docx  # python-docx
    except ImportError as e:  # pragma: no cover
        raise ParseError("解析 docx 需要 python-docx：`uv add python-docx`") from e
    try:
        d = docx.Document(str(p))
    except Exception as e:
        raise ParseError(f"docx 解析失败（{p.name}）：{e}") from e

    lines: list[str] = []
    for para in d.paragraphs:
        t = para.text.rstrip()
        if not t.strip():
            lines.append("")
            continue
        style = (para.style.name or "").lower() if para.style is not None else ""
        if style.startswith("heading") or style == "title":
            lines.append("#" * _heading_level(style) + " " + t.strip())
        else:
            lines.append(t)
    # 表格按 markdown 行展开
    for table in getattr(d, "tables", []):
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells]
            if any(cells):
                lines.append(" | ".join(cells))

    title = _docx_title(d) or p.stem
    return "\n".join(lines), title


def _docx_title(d) -> str:
    try:
        ct = (d.core_properties.title or "").strip()
        if ct:
            return ct
    except Exception:
        pass
    for para in d.paragraphs:
        if para.text.strip():
            return para.text.strip()
    return ""


# --------------------------------------------------------------------------- #
# PPTX（python-pptx，懒加载）
# --------------------------------------------------------------------------- #
def _parse_pptx(p: Path) -> tuple[str, str]:
    try:
        from pptx import Presentation
    except ImportError as e:  # pragma: no cover
        raise ParseError("解析 pptx 需要 python-pptx：`uv add python-pptx`") from e
    try:
        prs = Presentation(str(p))
    except Exception as e:
        raise ParseError(f"pptx 解析失败（{p.name}）：{e}") from e

    lines: list[str] = []
    doc_title = ""
    for i, slide in enumerate(prs.slides, 1):
        slide_title = _slide_title(slide)
        lines.append(f"## {slide_title or f'Slide {i}'}")
        if i == 1 and slide_title:
            doc_title = slide_title
        for shape in slide.shapes:
            if shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    txt = "".join(run.text for run in para.runs).strip()
                    if txt and txt != slide_title:
                        lines.append(txt)
            if shape.has_table:
                for row in shape.table.rows:
                    cells = [c.text.strip() for c in row.cells]
                    if any(cells):
                        lines.append(" | ".join(cells))
        lines.append("")
    return "\n".join(lines), (doc_title or p.stem)


def _slide_title(slide) -> str:
    try:
        if slide.shapes.title is not None and slide.shapes.title.text.strip():
            return slide.shapes.title.text.strip()
    except Exception:
        pass
    return ""


__all__ = ["ParsedDoc", "SUPPORTED_EXTS", "is_supported", "parse_file"]
