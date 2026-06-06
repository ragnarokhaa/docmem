"""parse 测试：md/txt 直读、docx/pptx 真实往返、pdf 调度（monkeypatch）。"""

from __future__ import annotations

import pytest

from docmem import parse
from docmem.errors import ParseError


def test_parse_md_title_and_text(tmp_path):
    p = tmp_path / "x.md"
    p.write_text("# 标题甲\n\n正文内容。\n", encoding="utf-8")
    d = parse.parse_file(p)
    assert d.title == "标题甲"
    assert "正文内容" in d.text
    assert d.ext == ".md"


def test_parse_txt_first_line_title(tmp_path):
    p = tmp_path / "y.txt"
    p.write_text("第一行做标题\n第二行正文\n", encoding="utf-8")
    d = parse.parse_file(p)
    assert d.title == "第一行做标题"


def test_unsupported_ext_raises(tmp_path):
    p = tmp_path / "z.bin"
    p.write_bytes(b"\x00\x01\x02")
    with pytest.raises(ParseError):
        parse.parse_file(p)


def test_empty_text_raises(tmp_path):
    p = tmp_path / "e.md"
    p.write_text("   \n\n  \n", encoding="utf-8")
    with pytest.raises(ParseError):
        parse.parse_file(p)


def test_missing_file_raises(tmp_path):
    with pytest.raises(ParseError):
        parse.parse_file(tmp_path / "nope.md")


def test_parse_docx_roundtrip(tmp_path):
    docx = pytest.importorskip("docx")
    p = tmp_path / "d.docx"
    doc = docx.Document()
    doc.add_heading("文档标题", level=1)
    doc.add_paragraph("第一段内容。")
    doc.add_heading("小节标题", level=2)
    doc.add_paragraph("第二段内容。")
    doc.save(str(p))

    d = parse.parse_file(p)
    assert "# 文档标题" in d.text       # heading 转写成 markdown
    assert "## 小节标题" in d.text
    assert "第一段内容" in d.text


def test_parse_pptx_roundtrip(tmp_path):
    pytest.importorskip("pptx")
    from pptx import Presentation

    p = tmp_path / "s.pptx"
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])  # Title + Content
    slide.shapes.title.text = "幻灯片标题"
    slide.placeholders[1].text = "要点一"
    prs.save(str(p))

    d = parse.parse_file(p)
    assert "## 幻灯片标题" in d.text     # 每页转写成二级标题
    assert "要点一" in d.text


def test_parse_pdf_dispatch_monkeypatch(tmp_path, monkeypatch):
    # 不依赖真实 PDF 字节：替换 pdfplumber.open 返回假 pages，仅验证调度与拼接
    pdfplumber = pytest.importorskip("pdfplumber")

    class FakePage:
        def extract_text(self):
            return "PDF 提取出的文本内容"

    class FakePDF:
        pages = [FakePage()]

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(pdfplumber, "open", lambda *a, **k: FakePDF())
    p = tmp_path / "f.pdf"
    p.write_bytes(b"%PDF-1.4 not-a-real-pdf")
    d = parse.parse_file(p)
    assert "PDF 提取出的文本内容" in d.text
    assert d.ext == ".pdf"
