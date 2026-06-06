"""两段式召回 + 问答（方案 §5.4）。

召回策略（``recall.strategy`` = auto | keyword | hybrid）：
  1. **keyword**：FTS5 关键词（BM25 排序）—— 免费、毫秒级（Hermes session_search 风格）。
  2. **hybrid**：BM25 列表 + 向量 KNN 列表，用 **RRF** 融合（TencentDB 风格）。
  3. **auto**：先关键词；命中数不足 ``max_results`` 时升级到 hybrid。

冲突标注（验收「跨文档矛盾能被标注」）：
  - 命中里 ``status='conflict'`` 的原子（ingest 治理时已打标）直接标注；
  - 再对命中集做跨文档两两检测（语义相近 + 否定极性相反），复用 govern 的启发式。

``answer()``：把命中原子 + L3 冻结快照喂给 LLM 作答，要求每句标 ``[ref:atom_id]``。
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field

from . import store
from .analyze import fts_query
from .config import Config
from .embed import Embedder
from .govern import _looks_contradictory


# --------------------------------------------------------------------------- #
# RRF
# --------------------------------------------------------------------------- #
def rrf_fuse(ranked_lists: list[list[str]], rrf_k: int = 60) -> dict[str, float]:
    """Reciprocal Rank Fusion：对多个 id 排名列表融合，返回 {id: score}（越大越靠前）。"""
    scores: dict[str, float] = {}
    for lst in ranked_lists:
        for rank, item in enumerate(lst):
            scores[item] = scores.get(item, 0.0) + 1.0 / (rrf_k + rank + 1)
    return scores


# --------------------------------------------------------------------------- #
# 数据类
# --------------------------------------------------------------------------- #
@dataclass
class RecallHit:
    atom: sqlite3.Row
    score: float
    source: str                      # keyword | vector | both
    conflict: bool = False


@dataclass
class RecallResult:
    query: str
    strategy_used: str               # keyword | hybrid
    hits: list[RecallHit] = field(default_factory=list)
    conflicts: list[tuple[str, str, str]] = field(default_factory=list)  # (a, b, note)


@dataclass
class AskResult:
    query: str
    answer: str
    recall: RecallResult


# --------------------------------------------------------------------------- #
# 召回
# --------------------------------------------------------------------------- #
def _keyword_search(con, query: str, lang: str, limit: int) -> list[sqlite3.Row]:
    expr = fts_query(query, lang)
    if not expr:
        return []
    return store.search_atoms(con, expr, limit=limit)


def _hybrid_search(con, embedder: Embedder, query: str, kw_rows, k: int, rrf_k: int):
    """返回 [(row, source, score)]，按 RRF 分数降序，长度 ≤ k。"""
    kw_ids = [r["atom_id"] for r in kw_rows]
    row_map = {r["atom_id"]: r for r in kw_rows}
    try:
        qv = embedder.encode([query], kind="query")[0]   # e5 检索用 query: 前缀
        vec_hits = store.knn_atoms(con, qv, k=max(k * 3, 15))
    except Exception:
        vec_hits = []
    vec_ids = [aid for (aid, _cos, _c) in vec_hits]

    fused = rrf_fuse([kw_ids, vec_ids], rrf_k)
    kwset, vecset = set(kw_ids), set(vec_ids)
    out = []
    for aid, sc in sorted(fused.items(), key=lambda kv: kv[1], reverse=True)[:k]:
        row = row_map.get(aid) or store.get_atom(con, aid)
        if row is None:
            continue
        src = "both" if aid in kwset and aid in vecset else ("keyword" if aid in kwset else "vector")
        out.append((row, src, sc))
    return out


def _detect_conflicts(embedder: Embedder, atoms, conflict_low: float) -> list[tuple[str, str, str]]:
    """命中集内跨文档两两矛盾检测（语义相近 + 否定极性/星期不一致）。"""
    out = []
    if len(atoms) < 2:
        return out
    vecs = embedder.encode([a["content"] for a in atoms])
    for i in range(len(atoms)):
        for j in range(i + 1, len(atoms)):
            if atoms[i]["doc_id"] == atoms[j]["doc_id"]:
                continue
            cos = float(vecs[i] @ vecs[j])
            if cos >= conflict_low and _looks_contradictory(atoms[i]["content"], atoms[j]["content"]):
                out.append((atoms[i]["atom_id"], atoms[j]["atom_id"], f"余弦 {cos:.2f}、疑似矛盾"))
    return out


def recall(
    con, embedder: Embedder, cfg: Config, query: str,
    *, strategy: str | None = None, scope: str = "atoms", k: int | None = None,
) -> RecallResult:
    strategy = (strategy or cfg.recall.strategy or "auto").lower()
    k = k or cfg.recall.max_results
    lang = cfg.ingest.bm25_language
    rrf_k = cfg.recall.rrf_k

    kw_rows = _keyword_search(con, query, lang, limit=max(k * 3, 15))

    if strategy == "keyword":
        used = "keyword"
        triples = [(r, "keyword", 1.0 / (i + 1)) for i, r in enumerate(kw_rows[:k])]
    elif strategy == "hybrid":
        used = "hybrid"
        triples = _hybrid_search(con, embedder, query, kw_rows, k, rrf_k)
    else:  # auto：关键词足够就用关键词，否则升级
        if len(kw_rows) >= k:
            used = "keyword"
            triples = [(r, "keyword", 1.0 / (i + 1)) for i, r in enumerate(kw_rows[:k])]
        else:
            used = "hybrid"
            triples = _hybrid_search(con, embedder, query, kw_rows, k, rrf_k)

    hits = [RecallHit(atom=row, score=sc, source=src) for (row, src, sc) in triples]
    for h in hits:
        if (h.atom["status"] or "") == "conflict":
            h.conflict = True
    conflicts = _detect_conflicts(embedder, [h.atom for h in hits], cfg.governance.conflict_cosine_low)
    flagged = {a for pair in conflicts for a in pair[:2]}
    for h in hits:
        if h.atom["atom_id"] in flagged:
            h.conflict = True
    return RecallResult(query=query, strategy_used=used, hits=hits, conflicts=conflicts)


# --------------------------------------------------------------------------- #
# 问答
# --------------------------------------------------------------------------- #
_ASK_SYSTEM = (
    "你是基于检索结果作答的助手。只依据提供的「记忆片段」回答、不杜撰；相关句子后用 "
    "[ref:atom_id] 标注依据；片段不足以回答时明说『记忆中未找到』；若片段间存在矛盾，指出并说明。"
)
_ASK_PROMPT = """问题：{query}

记忆片段（每条前为其 atom_id，可作 ref）：
<<<
{context}
>>>

请仅依据上述片段作答，并在相关句子后标注 [ref:atom_id]。"""


def answer(
    con, embedder: Embedder, cfg: Config, llm, query: str,
    *, l3_text: str = "", scope: str = "atoms", k: int | None = None,
) -> AskResult:
    rec = recall(con, embedder, cfg, query, scope=scope, k=k)
    context = "\n".join(
        f'[{h.atom["atom_id"]}] ({h.atom["type"]}) {h.atom["content"]}' for h in rec.hits
    ) or "（无相关片段）"
    system = _ASK_SYSTEM
    if l3_text.strip():
        system += "\n\n# 冻结记忆（会话级背景，始终在场）\n" + l3_text.strip()
    out = llm.complete(_ASK_PROMPT.format(query=query, context=context),
                       system=system, max_tokens=1000, temperature=0.2)
    return AskResult(query=query, answer=out, recall=rec)


__all__ = [
    "rrf_fuse", "recall", "answer",
    "RecallHit", "RecallResult", "AskResult",
]
