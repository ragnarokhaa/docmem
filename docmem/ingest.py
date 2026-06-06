"""Ingest 管线编排（方案 §5.1）：parse → chunk → 写 L0 → 抽 L1 → 治理 → 写 L1。

幂等：按文件内容 hash 跳过未变更文档；内容变更则级联删除旧版后重导。
不变量：每条 atom 的 ``source_ref`` 指向其来源 ``chunk_id``，经 :func:`store.drill_down`
可取回 L0 原文。
"""

from __future__ import annotations

import hashlib
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from . import chunk as chunkmod
from . import extract, govern as governmod, parse, store
from .analyze import fts_tokenize
from .config import Config
from .embed import Embedder
from .errors import IngestError, ParseError
from .paths import MemoryPaths

_SLUG_RE = re.compile(r"[^a-z0-9]+")


# --------------------------------------------------------------------------- #
# 标识 / hash
# --------------------------------------------------------------------------- #
def _slug(s: str) -> str:
    s = _SLUG_RE.sub("-", s.lower()).strip("-")
    return s[:40] or "doc"


def make_doc_id(path: str | Path) -> str:
    """稳定 doc_id = slug(文件名) + 绝对路径 hash 前 8 位（同一文件位置稳定不变）。"""
    p = Path(path).resolve()
    h = hashlib.sha256(str(p).encode("utf-8")).hexdigest()[:8]
    return f"{_slug(p.stem)}-{h}"


def file_hash(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blk in iter(lambda: f.read(65536), b""):
            h.update(blk)
    return h.hexdigest()


# --------------------------------------------------------------------------- #
# 报告
# --------------------------------------------------------------------------- #
@dataclass
class DocIngestReport:
    path: Path
    doc_id: str
    status: str                       # ingested | reingested | skipped | error
    title: str = ""
    n_chunks: int = 0
    n_candidates: int = 0
    n_atoms: int = 0
    by_type: dict[str, int] = field(default_factory=dict)
    deduped: int = 0
    dropped: int = 0
    conflicts: int = 0
    error: str = ""


@dataclass
class IngestReport:
    docs: list[DocIngestReport] = field(default_factory=list)

    @property
    def n_ingested(self) -> int:
        return sum(1 for d in self.docs if d.status in ("ingested", "reingested"))

    @property
    def n_skipped(self) -> int:
        return sum(1 for d in self.docs if d.status == "skipped")

    @property
    def n_error(self) -> int:
        return sum(1 for d in self.docs if d.status == "error")

    @property
    def total_atoms(self) -> int:
        return sum(d.n_atoms for d in self.docs)

    @property
    def total_chunks(self) -> int:
        return sum(d.n_chunks for d in self.docs)


# --------------------------------------------------------------------------- #
# 文件收集
# --------------------------------------------------------------------------- #
def collect_files(inputs) -> list[Path]:
    """把输入（文件/文件夹）展开为去重后的受支持文件列表（跳过隐藏项）。"""
    found: list[Path] = []
    for raw in inputs:
        p = Path(raw).expanduser()
        if p.is_dir():
            for f in sorted(p.rglob("*")):
                if not f.is_file() or not parse.is_supported(f):
                    continue
                rel = f.relative_to(p)
                if any(part.startswith(".") for part in rel.parts):
                    continue
                found.append(f)
        elif p.is_file():
            found.append(p)
        else:
            raise IngestError(f"路径不存在：{p}")
    seen: set[Path] = set()
    uniq: list[Path] = []
    for f in found:
        rp = f.resolve()
        if rp not in seen:
            seen.add(rp)
            uniq.append(f)
    return uniq


# --------------------------------------------------------------------------- #
# 单文件 ingest
# --------------------------------------------------------------------------- #
def _ref_md(doc_id: str, chunk_id: str, c: chunkmod.Chunk, src: Path) -> str:
    return (
        "<!-- docmem-chunk\n"
        f"doc_id: {doc_id}\nchunk_id: {chunk_id}\nord: {c.ord}\n"
        f"heading: {c.heading}\nsource: {src}\ntoken_len: {c.token_len}\n-->\n\n"
        + c.text + "\n"
    )


def ingest_file(
    con, paths: MemoryPaths, cfg: Config, embedder: Embedder, llm,
    file_path: str | Path, *, logger: Callable[[str], None] | None = None,
) -> DocIngestReport:
    """解析→切分→写 L0→抽 L1→治理→写 L1。整篇在一个事务内，失败回滚。"""
    p = Path(file_path)
    doc_id = make_doc_id(p)
    rep = DocIngestReport(path=p, doc_id=doc_id, status="ingested")
    try:
        h = file_hash(p)
        existing = store.get_document(con, doc_id)
        if existing is not None and existing["hash"] == h:
            rep.status = "skipped"
            rep.title = existing["title"] or ""
            rep.n_atoms = store.count_atoms(con, doc_id=doc_id)
            rep.n_chunks = con.execute(
                "SELECT COUNT(*) FROM chunks WHERE doc_id=?", (doc_id,)).fetchone()[0]
            return rep
        if existing is not None:
            store.delete_document_cascade(con, doc_id)
            shutil.rmtree(paths.refs_doc_dir(doc_id), ignore_errors=True)
            rep.status = "reingested"

        parsed = parse.parse_file(p)
        rep.title = parsed.title
        chunks = chunkmod.chunk_document(parsed.text, cfg.ingest.chunk)
        if not chunks:
            raise IngestError("切分得到 0 个 chunk")
        rep.n_chunks = len(chunks)
        lang = cfg.ingest.bm25_language

        # ---- 写 L0：documents + refs/ + chunks(+fts+vec) ----
        doc_dir = paths.refs_doc_dir(doc_id)
        doc_dir.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copy2(p, doc_dir / ("source" + parsed.ext))
        except OSError:
            pass

        store.insert_document(
            con, doc_id=doc_id, path=str(p.resolve()), title=parsed.title,
            hash=h, mtime=int(p.stat().st_mtime), status="ingested",
        )
        chunk_vecs = embedder.encode([c.text for c in chunks])
        chunk_inputs: list[tuple[str, str]] = []
        for i, c in enumerate(chunks):
            chunk_id = f"{doc_id}#c{c.ord:04d}"
            ref_file = doc_dir / f"chunk-{c.ord:04d}.md"
            ref_file.write_text(_ref_md(doc_id, chunk_id, c, p.resolve()), encoding="utf-8")
            store.insert_chunk(
                con, chunk_id=chunk_id, doc_id=doc_id, ord=c.ord, text=c.text,
                ref_path=str(ref_file), token_len=c.token_len,
                fts_text=fts_tokenize(c.text, lang), embedding=chunk_vecs[i],
            )
            chunk_inputs.append((chunk_id, c.text))

        # ---- 抽 L1（LLM）----
        candidates = []
        if llm is not None:
            candidates = extract.extract_atoms(doc_id, chunk_inputs, llm, logger=logger)
        rep.n_candidates = len(candidates)

        # ---- 治理 + 写 L1 ----
        result = governmod.govern(con, candidates, embedder, cfg)
        idx = 0
        for d in result.decisions:
            if d.action in (governmod.ACTION_ACCEPT, governmod.ACTION_CONFLICT):
                cand = d.candidate
                atom_id = f"{doc_id}#a{idx:04d}"
                idx += 1
                status = "conflict" if d.action == governmod.ACTION_CONFLICT else "active"
                store.insert_atom(
                    con, atom_id=atom_id, doc_id=doc_id, chunk_id=cand.chunk_id,
                    type=cand.type, content=cand.content, salience=cand.salience,
                    source_ref=cand.source_ref or cand.chunk_id, status=status,
                    fts_text=fts_tokenize(cand.content, lang), embedding=d.embedding,
                )
                if cand.type == "action_item":
                    store.insert_action_item(
                        con, atom_id=atom_id, owner=cand.owner, due=cand.due,
                        status="open", doc_id=doc_id,
                    )
                rep.n_atoms += 1
                rep.by_type[cand.type] = rep.by_type.get(cand.type, 0) + 1
                if d.action == governmod.ACTION_CONFLICT:
                    rep.conflicts += 1
            elif d.action == governmod.ACTION_DUP:
                rep.deduped += 1
            elif d.action == governmod.ACTION_DROP:
                rep.dropped += 1

        con.commit()
        return rep
    except (ParseError, IngestError) as e:
        con.rollback()
        rep.status, rep.error = "error", str(e)
        return rep
    except Exception as e:  # 兜底：任何意外都不该让整批 ingest 崩
        con.rollback()
        rep.status, rep.error = "error", f"{type(e).__name__}: {e}"
        return rep


def ingest_paths(
    con, paths: MemoryPaths, cfg: Config, embedder: Embedder, llm, inputs,
    *, logger: Callable[[str], None] | None = None,
) -> IngestReport:
    """对一组输入路径逐文件 ingest，汇总为 :class:`IngestReport`。"""
    report = IngestReport()
    for f in collect_files(inputs):
        report.docs.append(ingest_file(con, paths, cfg, embedder, llm, f, logger=logger))
    return report


__all__ = [
    "DocIngestReport", "IngestReport",
    "make_doc_id", "file_hash", "collect_files",
    "ingest_file", "ingest_paths",
]
