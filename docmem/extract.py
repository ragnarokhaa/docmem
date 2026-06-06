"""LLM 抽取 L1 原子（方案 §5.1 步骤3）。

逐 chunk 调云端 LLM，要求输出 JSON 数组；每条原子
``{type, content, salience, owner?, due?}``。鲁棒解析模型输出：去 markdown
围栏、用括号配对截取首个完整 ``[..]``、对截断补 ``]`` 兜底——实测镜像模型常把
数组包在 ```json 围栏里并自带 ``[``，故**不**用 assistant 预填（会和模型的 ``[``
嵌套错乱），只靠解析器宽进。

原子的 ``source_ref`` 直接取该 chunk 的 ``chunk_id`` —— 下钻锚点天然正确、
无需模型自报，保住 L1→L0 不变量。LLM 经参数注入，测试可用假客户端。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Iterable, Protocol

from . import jsonutil

#: L1 原子类型枚举（方案 §2.1 / §3）
ATOM_TYPES = (
    "fact", "decision", "action_item", "risk",
    "question", "entity", "term", "preference",
)
_TYPE_ALIASES = {
    "action": "action_item", "todo": "action_item", "task": "action_item",
    "definition": "term", "glossary": "term", "terminology": "term",
    "entity_name": "entity", "person": "entity", "project": "entity",
    "pref": "preference", "issue": "question", "open_question": "question",
    "risk_item": "risk",
}


class _LLMLike(Protocol):
    def complete(self, prompt: str, *, system: str | None = ...,
                 max_tokens: int | None = ..., temperature: float | None = ...,
                 prefill: str | None = ...) -> str: ...


@dataclass
class CandidateAtom:
    doc_id: str
    chunk_id: str
    type: str
    content: str
    salience: float = 0.5
    owner: str | None = None
    due: str | None = None
    source_ref: str = ""   # = chunk_id（下钻锚点）


_SYSTEM = "你是严谨的信息抽取器。只输出 JSON，不杜撰、不解释。"

_INSTR = """从下面的「文档片段」中抽取可复用的原子信息，输出 JSON 数组。每个元素形如：
{{"type": <类型>, "content": <一句自洽的事实，与原文同语言>, "salience": <0~1 重要度>, "owner": <负责人或 null>, "due": <截止期或 null>}}

类型枚举（只能取其一）：
  fact 事实 | decision 决策 | action_item 行动项 | risk 风险 | question 未决问题 | entity 实体(项目/人/系统) | term 术语/定义 | preference 偏好

要求：
- content 必须自洽、可独立理解、忠于原文，不臆造；同一信息只抽一次。
- 仅当 type 为 action_item 且片段明确给出时，才填 owner/due，否则一律 null。
- 没有可抽取的信息时，输出空数组 []。
- 只输出 JSON 数组本身，不要任何解释或 markdown 围栏。

文档片段：
<<<
{chunk}
>>>"""


def extract_atoms(
    doc_id: str,
    chunk_inputs: Iterable[tuple[str, str]],
    llm: _LLMLike,
    *,
    max_chunk_chars: int = 6000,
    max_tokens: int = 1500,
    logger: Callable[[str], None] | None = None,
) -> list[CandidateAtom]:
    """对 ``chunk_inputs``（(chunk_id, text) 序列）逐块抽取候选原子。

    单块解析/调用失败不致命（记日志后跳过），保证整篇 ingest 的鲁棒性。
    """
    out: list[CandidateAtom] = []
    for chunk_id, text in chunk_inputs:
        if not (text or "").strip():
            continue
        prompt = _INSTR.format(chunk=text[:max_chunk_chars])
        try:
            raw = llm.complete(prompt, system=_SYSTEM, max_tokens=max_tokens, temperature=0.0)
        except Exception as e:  # 单块失败不致命
            if logger:
                logger(f"抽取调用失败 {chunk_id}: {type(e).__name__}: {e}")
            continue
        for item in _parse_json_array(raw):
            cand = _to_candidate(doc_id, chunk_id, item)
            if cand is not None:
                out.append(cand)
    return out


def _parse_json_array(raw: str) -> list:
    """从模型输出中鲁棒地取出 JSON 数组（委托 :mod:`docmem.jsonutil`）。"""
    return jsonutil.parse_json_array(raw)


def _clean_opt(v: object) -> str | None:
    if v is None:
        return None
    s = str(v).strip()
    if not s or s.lower() in ("null", "none", "n/a", "na", "无", "待定"):
        return None
    return s[:120]


def _to_candidate(doc_id: str, chunk_id: str, item: object) -> CandidateAtom | None:
    if not isinstance(item, dict):
        return None
    content = str(item.get("content") or item.get("text") or "").strip()
    if not content:
        return None
    t = str(item.get("type") or "fact").strip().lower()
    t = _TYPE_ALIASES.get(t, t)
    if t not in ATOM_TYPES:
        t = "fact"
    try:
        sal = float(item.get("salience", 0.5))
    except (TypeError, ValueError):
        sal = 0.5
    sal = min(max(sal, 0.0), 1.0)
    owner = _clean_opt(item.get("owner")) if t == "action_item" else None
    due = _clean_opt(item.get("due")) if t == "action_item" else None
    return CandidateAtom(
        doc_id=doc_id, chunk_id=chunk_id, type=t, content=content[:2000],
        salience=sal, owner=owner, due=due, source_ref=chunk_id,
    )


__all__ = ["ATOM_TYPES", "CandidateAtom", "extract_atoms"]
