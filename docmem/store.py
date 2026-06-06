"""SQLite 存储层：连接、加载 sqlite-vec、建 schema、init 幂等。

存储栈 = SQLite + sqlite-vec(vec0) + FTS5。connect() 对每个连接都加载
sqlite-vec 扩展（vec0 虚拟表的查询需要本连接已加载该模块）。
"""

from __future__ import annotations

import importlib.resources as ir
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import sqlite_vec

from .config import bundled_default_text
from .errors import StoreError
from .paths import MemoryPaths

#: schema 版本，写入 meta 表，供后续迁移判断
SCHEMA_VERSION = 1

#: 期望存在的表/虚拟表（doctor 与测试据此校验）
EXPECTED_TABLES = frozenset(
    {
        "meta",
        "documents",
        "chunks",
        "chunks_fts",
        "chunks_vec",
        "atoms",
        "atoms_fts",
        "atoms_vec",
        "action_items",
        "sessions",
        "messages",
        "messages_fts",
        "profile_versions",
    }
)

#: 统计计数覆盖的实体表
_COUNT_TABLES = (
    "documents",
    "chunks",
    "atoms",
    "action_items",
    "sessions",
    "messages",
    "profile_versions",
)


def _load_schema_sql() -> str:
    return ir.files("docmem").joinpath("schema.sql").read_text("utf-8")


def connect(db_path: str | Path) -> sqlite3.Connection:
    """打开（必要时创建）数据库连接，加载 sqlite-vec，设好 pragma。"""
    con = sqlite3.connect(str(db_path))
    con.row_factory = sqlite3.Row
    try:
        con.enable_load_extension(True)
    except AttributeError as e:  # 该 Python 的 sqlite3 未编译扩展支持
        con.close()
        raise StoreError(
            "当前 Python 的 sqlite3 不支持加载扩展，无法使用 sqlite-vec"
        ) from e
    try:
        sqlite_vec.load(con)
    except Exception as e:  # pragma: no cover - 取决于本机 sqlite-vec 安装
        con.close()
        raise StoreError(f"加载 sqlite-vec 扩展失败：{e}") from e
    finally:
        con.enable_load_extension(False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    return con


def apply_schema(con: sqlite3.Connection) -> None:
    """执行 schema.sql（幂等），并写入 meta。"""
    con.executescript(_load_schema_sql())
    now = int(time.time())
    con.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', ?)",
        (str(SCHEMA_VERSION),),
    )
    con.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES('created_at', ?)",
        (str(now),),
    )
    con.commit()


def list_tables(con: sqlite3.Connection) -> set[str]:
    rows = con.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view')"
    ).fetchall()
    return {r[0] for r in rows}


def get_meta(con: sqlite3.Connection, key: str) -> str | None:
    row = con.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def vec_version(con: sqlite3.Connection) -> str:
    return con.execute("SELECT vec_version()").fetchone()[0]


def fts5_available(con: sqlite3.Connection) -> bool:
    """临时建一个 FTS5 表探测可用性。"""
    try:
        con.execute("CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x)")
        con.execute("DROP TABLE IF EXISTS _fts5_probe")
        return True
    except sqlite3.OperationalError:
        return False


def stats(con: sqlite3.Connection) -> dict[str, int]:
    """各实体表行数（doctor 用）。"""
    out: dict[str, int] = {}
    present = list_tables(con)
    for t in _COUNT_TABLES:
        if t in present:
            out[t] = con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
    return out


@dataclass
class InitReport:
    """init 结果，供 CLI 打印「建了什么 / 已存在」。"""

    home: Path
    already_initialized: bool
    wrote_config: bool
    created_db: bool
    created_dirs: list[Path] = field(default_factory=list)
    seeded_profile: list[Path] = field(default_factory=list)
    schema_version: int = SCHEMA_VERSION


def init_memory(paths: MemoryPaths) -> InitReport:
    """幂等地初始化记忆库：建目录 + 写 config + 建 schema + 种空 L3 文件。"""
    already = paths.is_initialized()
    db_existed = paths.db_file.exists()
    cfg_existed = paths.config_file.exists()

    created_dirs = [d for d in paths.all_dirs() if not d.exists()]
    paths.ensure_dirs()

    wrote_config = False
    if not cfg_existed:
        paths.config_file.write_text(bundled_default_text(), encoding="utf-8")
        wrote_config = True

    con = connect(paths.db_file)
    try:
        apply_schema(con)
    finally:
        con.close()

    seeded: list[Path] = []
    for p in (paths.memory_md, paths.user_md):
        if not p.exists():
            p.write_text("", encoding="utf-8")
            seeded.append(p)

    return InitReport(
        home=paths.home,
        already_initialized=already,
        wrote_config=wrote_config,
        created_db=not db_existed,
        created_dirs=created_dirs,
        seeded_profile=seeded,
    )


def open_store(paths: MemoryPaths) -> sqlite3.Connection:
    """打开已初始化的记忆库；未初始化则报错。"""
    if not paths.db_file.exists():
        raise StoreError(
            f"记忆库未初始化（缺 {paths.db_file}）。先运行 `docmem init`。"
        )
    return connect(paths.db_file)


# =========================================================================== #
# M1：写入 / 读取 / 级联删除 / 下钻 / 向量近邻
#
# FTS5 用常规表：写入路径在基表插入后，按对齐的 rowid 写入 *_fts 的「分词形式」；
# 向量写入 *_vec（chunk_id/atom_id + L2 归一化 embedding）。
# =========================================================================== #
def _now() -> int:
    return int(time.time())


def _serialize_vec(embedding) -> bytes:
    """numpy 向量 / 序列 → sqlite-vec 的 float32 blob。"""
    arr = np.asarray(embedding, dtype=np.float32).ravel()
    return sqlite_vec.serialize_float32(arr.tolist())


# ---- documents ----
def insert_document(
    con, *, doc_id, path, title, hash, mtime, status="ingested", ingested_at=None
):
    con.execute(
        "INSERT OR REPLACE INTO documents"
        "(doc_id, path, title, hash, mtime, ingested_at, status) VALUES(?,?,?,?,?,?,?)",
        (doc_id, path, title, hash, mtime, ingested_at or _now(), status),
    )


def get_document(con, doc_id):
    return con.execute("SELECT * FROM documents WHERE doc_id=?", (doc_id,)).fetchone()


def get_document_by_path(con, path):
    return con.execute("SELECT * FROM documents WHERE path=?", (path,)).fetchone()


def set_document_status(con, doc_id, status):
    con.execute("UPDATE documents SET status=? WHERE doc_id=?", (status, doc_id))


# ---- chunks（L0） ----
def insert_chunk(
    con, *, chunk_id, doc_id, ord, text, ref_path, token_len, fts_text, embedding=None
):
    cur = con.execute(
        "INSERT INTO chunks(chunk_id, doc_id, ord, text, ref_path, token_len) VALUES(?,?,?,?,?,?)",
        (chunk_id, doc_id, ord, text, ref_path, token_len),
    )
    con.execute("INSERT INTO chunks_fts(rowid, text) VALUES(?, ?)", (cur.lastrowid, fts_text))
    if embedding is not None:
        con.execute(
            "INSERT INTO chunks_vec(chunk_id, embedding) VALUES(?, ?)",
            (chunk_id, _serialize_vec(embedding)),
        )
    return cur.lastrowid


def get_chunk(con, chunk_id):
    return con.execute("SELECT * FROM chunks WHERE chunk_id=?", (chunk_id,)).fetchone()


def list_chunks(con, doc_id):
    return con.execute(
        "SELECT * FROM chunks WHERE doc_id=? ORDER BY ord", (doc_id,)
    ).fetchall()


def find_document(con, key):
    """按 doc_id 精确，否则按 doc_id 前缀 / path / title 模糊匹配，返回首个文档行。"""
    row = get_document(con, key)
    if row:
        return row
    like = f"%{key}%"
    return con.execute(
        "SELECT * FROM documents WHERE doc_id LIKE ? OR path LIKE ? OR title LIKE ? "
        "ORDER BY ingested_at DESC LIMIT 1",
        (f"{key}%", like, like),
    ).fetchone()


# ---- atoms（L1） ----
def insert_atom(
    con, *, atom_id, doc_id, chunk_id, type, content, salience, source_ref,
    fts_text, status="active", created_at=None, embedding=None
):
    cur = con.execute(
        "INSERT INTO atoms"
        "(atom_id, doc_id, chunk_id, type, content, salience, source_ref, status, created_at)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (atom_id, doc_id, chunk_id, type, content, salience, source_ref,
         status, created_at or _now()),
    )
    con.execute("INSERT INTO atoms_fts(rowid, content) VALUES(?, ?)", (cur.lastrowid, fts_text))
    if embedding is not None:
        con.execute(
            "INSERT INTO atoms_vec(atom_id, embedding) VALUES(?, ?)",
            (atom_id, _serialize_vec(embedding)),
        )
    return cur.lastrowid


def get_atom(con, atom_id):
    return con.execute("SELECT * FROM atoms WHERE atom_id=?", (atom_id,)).fetchone()


def insert_action_item(con, *, atom_id, owner, due, status, doc_id):
    con.execute(
        "INSERT OR REPLACE INTO action_items(atom_id, owner, due, status, doc_id) VALUES(?,?,?,?,?)",
        (atom_id, owner, due, status, doc_id),
    )


def list_atoms(con, *, doc_id=None, type=None, status=None, limit=100):
    q = "SELECT * FROM atoms"
    cond, args = [], []
    if doc_id:
        cond.append("doc_id=?"); args.append(doc_id)
    if type:
        cond.append("type=?"); args.append(type)
    if status:
        cond.append("status=?"); args.append(status)
    if cond:
        q += " WHERE " + " AND ".join(cond)
    q += " ORDER BY created_at, rowid LIMIT ?"
    args.append(limit)
    return con.execute(q, args).fetchall()


def count_atoms(con, *, doc_id=None) -> int:
    if doc_id:
        return con.execute("SELECT COUNT(*) FROM atoms WHERE doc_id=?", (doc_id,)).fetchone()[0]
    return con.execute("SELECT COUNT(*) FROM atoms").fetchone()[0]


def list_action_items(con, *, status=None, owner=None, limit=200):
    """跨文档行动项清单（JOIN atoms 取内容），可按 status / owner 过滤。"""
    q = ("SELECT ai.atom_id, ai.owner, ai.due, ai.status, ai.doc_id, "
         "a.content, a.source_ref FROM action_items ai JOIN atoms a ON a.atom_id = ai.atom_id")
    cond, args = [], []
    if status:
        cond.append("ai.status = ?")
        args.append(status)
    if owner:
        cond.append("ai.owner LIKE ?")
        args.append(f"%{owner}%")
    if cond:
        q += " WHERE " + " AND ".join(cond)
    q += " ORDER BY ai.doc_id, a.rowid LIMIT ?"
    args.append(limit)
    return con.execute(q, args).fetchall()


def search_atoms(con, match_expr, *, limit=10):
    """FTS5 关键词检索 atoms（match_expr 由 analyze.fts_query 生成；bm25 升序=更相关）。"""
    if not match_expr:
        return []
    return con.execute(
        "SELECT a.*, bm25(atoms_fts) AS score FROM atoms_fts f "
        "JOIN atoms a ON a.rowid = f.rowid WHERE atoms_fts MATCH ? "
        "ORDER BY score LIMIT ?",
        (match_expr, limit),
    ).fetchall()


def knn_atoms(con, embedding, *, k=5, exclude_doc=None):
    """向量近邻：返回 [(atom_id, cosine, content)]，按相似度降序。

    向量已 L2 归一化，sqlite-vec 默认 L2 距离 d 与 cosine 的关系：cos = 1 - d²/2。
    """
    rows = con.execute(
        "SELECT atom_id, distance FROM atoms_vec WHERE embedding MATCH ? "
        "ORDER BY distance LIMIT ?",
        (_serialize_vec(embedding), k),
    ).fetchall()
    out = []
    for r in rows:
        a = con.execute(
            "SELECT content, doc_id FROM atoms WHERE atom_id=?", (r["atom_id"],)
        ).fetchone()
        if a is None:
            continue
        if exclude_doc and a["doc_id"] == exclude_doc:
            continue
        d = float(r["distance"])
        cos = max(-1.0, min(1.0, 1.0 - (d * d) / 2.0))
        out.append((r["atom_id"], cos, a["content"]))
    return out


def drill_down(con, ref):
    """把 atom 的 source_ref / atom_id / chunk_id 解析回 L0 chunk 行（含逐字 text）。

    这是 L1→L0 可下钻不变量的解析入口：source_ref 常态即 chunk_id，直接命中。
    """
    if not ref:
        return None
    row = get_chunk(con, ref)
    if row:
        return row
    atom = get_atom(con, ref)
    if atom:
        return get_chunk(con, atom["chunk_id"])
    a2 = con.execute(
        "SELECT chunk_id FROM atoms WHERE source_ref=? LIMIT 1", (ref,)
    ).fetchone()
    if a2:
        return get_chunk(con, a2["chunk_id"])
    return None


def delete_document_cascade(con, doc_id):
    """删除某文档的全部 L0/L1 数据（含 FTS 影子行与向量行），用于内容变更后重导。"""
    chunk_rowids = [r[0] for r in con.execute(
        "SELECT rowid FROM chunks WHERE doc_id=?", (doc_id,)).fetchall()]
    atom_rowids = [r[0] for r in con.execute(
        "SELECT rowid FROM atoms WHERE doc_id=?", (doc_id,)).fetchall()]
    chunk_ids = [r[0] for r in con.execute(
        "SELECT chunk_id FROM chunks WHERE doc_id=?", (doc_id,)).fetchall()]
    atom_ids = [r[0] for r in con.execute(
        "SELECT atom_id FROM atoms WHERE doc_id=?", (doc_id,)).fetchall()]
    for cid in chunk_ids:
        con.execute("DELETE FROM chunks_vec WHERE chunk_id=?", (cid,))
    for aid in atom_ids:
        con.execute("DELETE FROM atoms_vec WHERE atom_id=?", (aid,))
    for rid in chunk_rowids:
        con.execute("DELETE FROM chunks_fts WHERE rowid=?", (rid,))
    for rid in atom_rowids:
        con.execute("DELETE FROM atoms_fts WHERE rowid=?", (rid,))
    con.execute("DELETE FROM action_items WHERE doc_id=?", (doc_id,))
    con.execute("DELETE FROM atoms WHERE doc_id=?", (doc_id,))
    con.execute("DELETE FROM chunks WHERE doc_id=?", (doc_id,))
    con.execute("DELETE FROM documents WHERE doc_id=?", (doc_id,))


__all__ = [
    "SCHEMA_VERSION",
    "EXPECTED_TABLES",
    "connect",
    "apply_schema",
    "init_memory",
    "open_store",
    "list_tables",
    "get_meta",
    "vec_version",
    "fts5_available",
    "stats",
    "InitReport",
    # M1
    "insert_document",
    "get_document",
    "get_document_by_path",
    "set_document_status",
    "insert_chunk",
    "get_chunk",
    "insert_atom",
    "get_atom",
    "insert_action_item",
    "list_atoms",
    "count_atoms",
    "list_action_items",
    "search_atoms",
    "knn_atoms",
    "drill_down",
    "delete_document_cascade",
    "list_chunks",
    "find_document",
]
