"""存储层测试：schema 完整、init 幂等、FTS5 往返、vec0 KNN。"""

from __future__ import annotations

import numpy as np
import pytest
import sqlite_vec

from docmem import store
from docmem.errors import StoreError


def test_init_creates_schema_dirs_and_files(home):
    report = store.init_memory(home)
    assert report.created_db is True
    assert report.wrote_config is True
    # 目录
    for d in home.all_dirs():
        assert d.is_dir()
    # 文件
    assert home.config_file.exists()
    assert home.db_file.exists()
    assert home.memory_md.exists()
    assert home.user_md.exists()
    # schema
    con = store.open_store(home)
    try:
        assert store.EXPECTED_TABLES - store.list_tables(con) == set()
        assert store.get_meta(con, "schema_version") == str(store.SCHEMA_VERSION)
        assert store.fts5_available(con) is True
        assert store.vec_version(con).startswith("v")
    finally:
        con.close()


def test_init_idempotent_preserves_data(home):
    store.init_memory(home)
    con = store.open_store(home)
    con.execute(
        "INSERT INTO chunks(chunk_id,doc_id,ord,text,ref_path,token_len) VALUES (?,?,?,?,?,?)",
        ("d1#c1", "d1", 0, "hello world", "refs/d1/chunk-0000.md", 2),
    )
    con.commit()
    con.close()

    # 二次 init 不应破坏已有数据，也不重写 config
    report = store.init_memory(home)
    assert report.already_initialized is True
    assert report.created_db is False
    assert report.wrote_config is False

    con = store.open_store(home)
    try:
        assert con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] == 1
    finally:
        con.close()


def test_fts5_roundtrip_and_rowid_join(initialized):
    con = store.open_store(initialized)
    try:
        cur = con.execute(
            "INSERT INTO chunks(chunk_id,doc_id,ord,text,ref_path,token_len) VALUES (?,?,?,?,?,?)",
            ("d1#c1", "d1", 0, "原文逐字保留", "refs/d1/chunk-0000.md", 6),
        )
        rid = cur.lastrowid
        # 写入路径：FTS 存「分词后」形式，rowid 与基表对齐
        con.execute("INSERT INTO chunks_fts(rowid, text) VALUES (?, ?)", (rid, "向量 召回 去重"))
        con.commit()

        rows = con.execute(
            "SELECT c.chunk_id, c.text FROM chunks_fts f JOIN chunks c ON c.rowid=f.rowid "
            "WHERE chunks_fts MATCH '向量'"
        ).fetchall()
        assert [r["chunk_id"] for r in rows] == ["d1#c1"]
        # JOIN 回来的是逐字原文，而非分词形式
        assert rows[0]["text"] == "原文逐字保留"

        # 删除按 rowid 同步
        con.execute("DELETE FROM chunks WHERE chunk_id='d1#c1'")
        con.execute("DELETE FROM chunks_fts WHERE rowid=?", (rid,))
        con.commit()
        assert con.execute("SELECT COUNT(*) FROM chunks_fts WHERE chunks_fts MATCH '向量'").fetchone()[0] == 0
    finally:
        con.close()


def test_vec0_knn_returns_nearest(initialized):
    con = store.open_store(initialized)
    try:
        def vec(i):
            a = np.zeros(1024, dtype=np.float32)
            a[i] = 1.0
            return sqlite_vec.serialize_float32(a.tolist())

        con.execute("INSERT INTO chunks_vec(chunk_id, embedding) VALUES (?,?)", ("a", vec(0)))
        con.execute("INSERT INTO chunks_vec(chunk_id, embedding) VALUES (?,?)", ("b", vec(1)))
        con.commit()

        q = np.zeros(1024, dtype=np.float32)
        q[0] = 0.9
        rows = con.execute(
            "SELECT chunk_id FROM chunks_vec WHERE embedding MATCH ? ORDER BY distance LIMIT 2",
            (sqlite_vec.serialize_float32(q.tolist()),),
        ).fetchall()
        assert rows[0]["chunk_id"] == "a"  # 最近邻
    finally:
        con.close()


def test_open_store_requires_init(home):
    with pytest.raises(StoreError):
        store.open_store(home)
