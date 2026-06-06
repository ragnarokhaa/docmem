"""profile 测试（§9 L3 预算）：预算永不超 + 触发合并 + 留版本 + 手改 + 回退 + 蒸馏。"""

from __future__ import annotations

import json

import pytest

from docmem import embed, profile, store
from docmem.config import Config
from docmem.errors import ProfileError


def _seed_atom(con, emb, i, t, c):
    store.insert_atom(con, atom_id=f"d#a{i}", doc_id="d", chunk_id="d#c0", type=t,
                      content=c, salience=0.5, source_ref="d#c0",
                      fts_text=c, embedding=emb.encode([c])[0])


def test_budget_never_exceeds_and_writes_version(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        big = "\n".join(f"- 很长的记忆条目编号 {i} 用于撑爆字符预算上限阈值反复填充内容" for i in range(300))
        assert len(big) > cfg.profile.memory_char_limit
        res = profile.write_profile(con, initialized, cfg, "memory", big, "overflow")
        content = initialized.memory_md.read_text("utf-8")
        assert len(content) <= cfg.profile.memory_char_limit     # 硬约束：永不超预算
        assert res.truncated
        n = con.execute("SELECT COUNT(*) FROM profile_versions WHERE target='memory'").fetchone()[0]
        assert n >= 1                                            # 留了版本
    finally:
        con.close()


def test_user_budget_enforced(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        profile.write_profile(con, initialized, cfg, "user", "x" * 5000, "t")
        assert len(initialized.user_md.read_text("utf-8")) <= cfg.profile.user_char_limit
    finally:
        con.close()


def test_consolidate_dedups_and_fits():
    cfg = Config.default()
    # 足够多行以越过预算上限，触发治理（去重）；500×~9字 ≈ 4500 > 2200
    dup = "\n".join(["- 同一条重复内容"] * 500)
    assert len(dup) > cfg.profile.memory_char_limit
    out = profile._consolidate(dup, cfg.profile.memory_char_limit, cfg, None)
    assert out.count("同一条重复内容") == 1     # 超预算 → 去重合并为一条
    assert len(out) <= cfg.profile.memory_char_limit


def test_memory_add_replace_remove(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        profile.memory_op(con, initialized, cfg, "add", "memory", text="条目甲")
        profile.memory_op(con, initialized, cfg, "add", "memory", text="条目乙")
        assert "条目甲" in initialized.memory_md.read_text("utf-8")
        profile.memory_op(con, initialized, cfg, "replace", "memory", text="条目甲已改", match="条目甲")
        c = initialized.memory_md.read_text("utf-8")
        assert "条目甲已改" in c
        profile.memory_op(con, initialized, cfg, "remove", "memory", match="条目乙")
        assert "条目乙" not in initialized.memory_md.read_text("utf-8")
    finally:
        con.close()


def test_memory_match_ambiguous_raises(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        profile.memory_op(con, initialized, cfg, "add", "memory", text="重复词A")
        profile.memory_op(con, initialized, cfg, "add", "memory", text="重复词B")
        with pytest.raises(ProfileError):
            profile.memory_op(con, initialized, cfg, "remove", "memory", match="重复词")
    finally:
        con.close()


def test_rollback_restores_previous(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        profile.write_profile(con, initialized, cfg, "memory", "- 初始内容", "v1")
        profile.write_profile(con, initialized, cfg, "memory", "- 修改后内容", "v2")
        assert "修改后内容" in initialized.memory_md.read_text("utf-8")
        profile.rollback(con, initialized, cfg, "memory")
        assert "初始内容" in initialized.memory_md.read_text("utf-8")
    finally:
        con.close()


def test_distill_fallback_within_budget(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    emb = embed.HashEmbedder()
    try:
        _seed_atom(con, emb, 0, "term", "术语甲：一段定义说明")
        _seed_atom(con, emb, 1, "decision", "决策乙已经定下来")
        _seed_atom(con, emb, 2, "preference", "偏好：摘要要简洁")
        con.commit()
        wm, wu = profile.distill(con, initialized, cfg, None)
        assert wm.chars <= wm.limit and wu.chars <= wu.limit
        assert "术语甲" in initialized.memory_md.read_text("utf-8")
        assert "偏好" in initialized.user_md.read_text("utf-8")
    finally:
        con.close()


def test_distill_llm_oversized_is_capped(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    emb = embed.HashEmbedder()
    try:
        _seed_atom(con, emb, 0, "term", "术语")
        con.commit()

        class HugeLLM:
            def complete(self, prompt, **k):
                return json.dumps(
                    {"memory": [f"很长很长很长的记忆条目编号{i}填充" for i in range(300)],
                     "user": [f"很长偏好条目{i}" for i in range(200)]},
                    ensure_ascii=False,
                )

        profile.distill(con, initialized, cfg, HugeLLM())
        assert len(initialized.memory_md.read_text("utf-8")) <= cfg.profile.memory_char_limit
        assert len(initialized.user_md.read_text("utf-8")) <= cfg.profile.user_char_limit
    finally:
        con.close()


def test_frozen_snapshot_has_usage_header(initialized):
    con = store.open_store(initialized)
    cfg = Config.load(initialized)
    try:
        profile.write_profile(con, initialized, cfg, "memory", "- 记一条要点", "t")
        snap = profile.frozen_snapshot(initialized, cfg)
        assert "MEMORY.md" in snap and "用量" in snap and "记一条要点" in snap
    finally:
        con.close()
