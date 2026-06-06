"""写入前治理（方案 §5.1 步骤4；架构不变量 §5：去重 + 冲突检测 + 安全扫描）。

对每条候选原子按序裁决：
  1) 安全扫描：:func:`security.scan_text`；命中 block → drop（不入库、不上流 L3）。
  2) 去重：用 embedder 向量化，cos ≥ ``dedup_cosine`` 视为重复 → skip（先批内、再库内 KNN）。
  3) 冲突检测：与库内语义相近原子比对，若否定极性相反 → 标记 conflict（仍入库、打标）。
  4) 否则 accept（status=active）。

只有 accept / conflict 的原子最终写入；dup / drop 不写。返回逐条决策 + 统计。
冲突检测在 M1 为轻量启发式（否定极性），M3 再以 LLM 深化跨文档矛盾识别。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from . import security, store
from .config import Config
from .embed import Embedder
from .extract import CandidateAtom

ACTION_ACCEPT = "accept"
ACTION_DUP = "dup"
ACTION_DROP = "drop"
ACTION_CONFLICT = "conflict"

_NEG_ZH = ("不", "没", "无", "非", "未", "勿", "别", "禁止", "拒绝", "取消", "并未", "尚未")
_NEG_EN = (" not ", " no ", " never ", " cannot ", " can't ", " won't ",
           " isn't ", " aren't ", " don't ", " doesn't ", " didn't ", " without ")


@dataclass
class Decision:
    candidate: CandidateAtom
    action: str                       # accept | dup | drop | conflict
    reason: str
    embedding: np.ndarray | None = None
    related: str | None = None        # 关联到的重复/冲突原子标识
    findings: list = field(default_factory=list)


@dataclass
class GovernResult:
    decisions: list[Decision] = field(default_factory=list)

    @property
    def accepted(self) -> list[Decision]:
        return [d for d in self.decisions if d.action in (ACTION_ACCEPT, ACTION_CONFLICT)]

    def counts(self) -> dict[str, int]:
        out = {ACTION_ACCEPT: 0, ACTION_DUP: 0, ACTION_DROP: 0, ACTION_CONFLICT: 0}
        for d in self.decisions:
            out[d.action] = out.get(d.action, 0) + 1
        return out


def _neg_count(text: str) -> int:
    t = (text or "").lower()
    return sum(f" {t} ".count(m) for m in _NEG_EN) + sum(t.count(m) for m in _NEG_ZH)


# 星期别名 → 0~6（中英），用于「同主题但星期取值不同」的矛盾信号
_DAYS = [
    ("monday", "周一", "星期一", "礼拜一"),
    ("tuesday", "周二", "星期二", "礼拜二"),
    ("wednesday", "周三", "星期三", "礼拜三"),
    ("thursday", "周四", "星期四", "礼拜四"),
    ("friday", "周五", "星期五", "礼拜五"),
    ("saturday", "周六", "星期六", "礼拜六"),
    ("sunday", "周日", "周天", "星期日", "星期天", "礼拜日", "礼拜天"),
]
_DAY_INDEX: dict[str, int] = {w: i for i, aliases in enumerate(_DAYS) for w in aliases}


def _weekday_set(s: str) -> set[int]:
    low = s.lower()
    return {idx for token, idx in _DAY_INDEX.items() if token in low}


def _looks_contradictory(a: str, b: str) -> bool:
    """轻量矛盾启发式（同主题，调用方已用 cos 过滤）：

    ① 否定极性相反（一句有否定词、另一句没有）；或
    ② 两句都含星期、但星期不同（如『周五』vs『周一』，强信号、低误报）。

    数字泛指太噪（『第 1 项』vs『第 2 项』并非矛盾），故只取星期这类高信号取值。
    真正通用的矛盾判定需 NLI/LLM，列为后续增强。
    """
    if (_neg_count(a) > 0) != (_neg_count(b) > 0):
        return True
    wa, wb = _weekday_set(a), _weekday_set(b)
    return bool(wa and wb and wa.isdisjoint(wb))


def govern(con, candidates, embedder: Embedder, cfg: Config) -> GovernResult:
    """对候选原子做治理裁决（不直接写库；写入由 ingest 据 accepted 决策执行）。"""
    gov = cfg.governance
    result = GovernResult()
    contents = [c.content for c in candidates]
    vecs = (embedder.encode(contents) if contents
            else np.zeros((0, embedder.dimensions), dtype=np.float32))
    accepted: list[tuple[np.ndarray, str]] = []  # 批内已接受向量（用于批内去重）

    for i, cand in enumerate(candidates):
        v = vecs[i] if i < len(vecs) else None

        # 1) 安全扫描
        if gov.security_scan:
            rep = security.scan_text(cand.content)
            if rep.blocked:
                result.decisions.append(Decision(
                    cand, ACTION_DROP,
                    "安全扫描拦截：" + ",".join(sorted(rep.categories())),
                    v, None, rep.findings,
                ))
                continue

        # 2) 去重（先批内，再库内 KNN）
        dup_of = None
        if v is not None:
            for pv, pid in accepted:
                if float(pv @ v) >= gov.dedup_cosine:
                    dup_of = pid
                    break
            if dup_of is None:
                for atom_id, cos, _content in store.knn_atoms(con, v, k=3):
                    if cos >= gov.dedup_cosine:
                        dup_of = atom_id
                        break
        if dup_of is not None:
            result.decisions.append(Decision(
                cand, ACTION_DUP, f"与 {dup_of} 余弦 ≥ {gov.dedup_cosine}", v, dup_of))
            continue

        # 3) 冲突检测（库内近邻 + 否定极性）
        conflict_with = None
        if gov.conflict_detection and v is not None:
            for atom_id, cos, content in store.knn_atoms(con, v, k=5):
                if cos >= gov.conflict_cosine_low and _looks_contradictory(cand.content, content):
                    conflict_with = atom_id
                    break

        action = ACTION_CONFLICT if conflict_with else ACTION_ACCEPT
        reason = f"与 {conflict_with} 疑似矛盾" if conflict_with else "新原子"
        result.decisions.append(Decision(cand, action, reason, v, conflict_with))
        if v is not None:
            accepted.append((v, f"本批#{i}"))

    return result


__all__ = [
    "ACTION_ACCEPT", "ACTION_DUP", "ACTION_DROP", "ACTION_CONFLICT",
    "Decision", "GovernResult", "govern",
]
