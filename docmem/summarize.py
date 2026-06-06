"""Summarize：从 L1 原子产出 L2 文档摘要 + Mermaid 画布（方案 §5.2）。

产物（交付物）：
  - ``scenarios/<doc_id>.md``：结构化摘要，分 TL;DR / 关键决策 / 行动项 / 风险与未决 /
    实体与术语 / 与历史的关联，**每条都带可解析的 ``[ref:<id>]``**。
  - ``canvas/<run_id>.mmd``：Mermaid 大纲画布，节点标签内含真实 ref，可 grep + 下钻。

不变量保证：摘要由原子组织而来，渲染时对每条 bullet 校验 ref——LLM 给的 ref 必须命中
本文档的 atom_id/chunk_id 才保留；若一条没有有效 ref，用 token 重叠兜底挂上最相关原子的
``source_ref``。于是「每条都带可解析 ref、可经 store.drill_down 取回 L0 原文」恒成立。

符号化短期记忆：摘要只喂给 LLM「原子清单 + 画布」，不堆原文（§5.2）。LLM 失败时回退到
确定性分组摘要，保证产物始终可用、可溯源。
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import jsonutil, store
from .config import Config
from .errors import SummarizeError
from .paths import MemoryPaths

# 摘要分节：(JSON key, 标题)
_SECTIONS = [
    ("tldr", "TL;DR"),
    ("decisions", "关键决策"),
    ("action_items", "行动项"),
    ("risks_questions", "风险与未决"),
    ("entities_terms", "实体与术语"),
    ("relations", "与历史的关联"),
]

# atom type → 回退分组的目标 section
_TYPE_TO_SECTION = {
    "decision": "decisions",
    "action_item": "action_items",
    "risk": "risks_questions",
    "question": "risks_questions",
    "entity": "entities_terms",
    "term": "entities_terms",
    "fact": "tldr",
    "preference": "tldr",
}

_REF_RE = re.compile(r"\[ref:([^\]]+)\]")
_WORD_RE = re.compile(r"[A-Za-z0-9_]+|[㐀-鿿豈-﫿]")

_SYSTEM = "你是严谨的文档摘要器。只输出 JSON，忠于给定原子、不杜撰、不解释。"


@dataclass
class SummaryResult:
    doc_id: str
    title: str
    scenario_path: Path
    canvas_path: Path
    n_lines: int
    n_refs: int
    used_fallback: bool


# --------------------------------------------------------------------------- #
# ref 解析 / 校验
# --------------------------------------------------------------------------- #
def parse_refs(text: str) -> list[str]:
    """从一段文本里取出所有 ``[ref:a b c]`` 内的 id。"""
    out: list[str] = []
    for m in _REF_RE.finditer(text):
        out.extend(x for x in m.group(1).split() if x)
    return out


def iter_ref_lines(md: str):
    """产出摘要里每条 bullet 行 (line, refs)。"""
    for line in md.splitlines():
        if line.lstrip().startswith("- "):
            yield line, parse_refs(line)


def validate(con, md: str) -> tuple[int, int, list[str]]:
    """返回 (bullet 总数, 带 ref 的条数, 无法 drill 解析的 ref 列表)。"""
    lines = list(iter_ref_lines(md))
    with_ref = sum(1 for _, refs in lines if refs)
    unresolved = [r for _, refs in lines for r in refs if store.drill_down(con, r) is None]
    return len(lines), with_ref, unresolved


# --------------------------------------------------------------------------- #
# Mermaid 画布
# --------------------------------------------------------------------------- #
def _node_id(ref: str) -> str:
    return "n_" + re.sub(r"[^0-9A-Za-z]", "_", ref)


def _esc(label: str) -> str:
    """Mermaid 节点标签安全化：去引号/方括号/竖线/换行。"""
    return (label.replace('"', "'").replace("[", "(").replace("]", ")")
            .replace("|", "/").replace("\n", " ").strip())[:60]


def build_canvas(title: str, doc_id: str, chunks, atoms) -> str:
    """构建 Mermaid 画布：doc → chunk → atom，节点标签含真实 ref（可 grep+下钻）。"""
    by_chunk: dict[str, list] = {}
    for a in atoms:
        by_chunk.setdefault(a["chunk_id"], []).append(a)
    chunk_head = {c["chunk_id"]: (c["text"] or "").strip().splitlines()[0] if (c["text"] or "").strip() else c["chunk_id"]
                  for c in chunks}

    lines = [
        "%% docmem L2 画布：节点标签含真实 ref，可 `docmem drill-down <ref>` 下钻",
        "graph TD",
        f'  doc["{_esc(title or doc_id)}"]',
    ]
    for cid, alist in by_chunk.items():
        cnode = _node_id(cid)
        lines.append(f'  doc --> {cnode}["{_esc(cid + " · " + chunk_head.get(cid, ""))}"]')
        for a in alist:
            anode = _node_id(a["atom_id"])
            label = f'{a["atom_id"]} · {a["type"]}: {a["content"]}'
            lines.append(f'  {cnode} --> {anode}["{_esc(label)}"]')
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------- #
# LLM 提示 + 渲染
# --------------------------------------------------------------------------- #
def _atoms_menu(atoms, ai_map) -> str:
    rows = []
    for a in atoms:
        extra = ""
        if a["type"] == "action_item" and a["atom_id"] in ai_map:
            owner, due = ai_map[a["atom_id"]]
            bits = [b for b in (f"owner={owner}" if owner else "", f"due={due}" if due else "") if b]
            if bits:
                extra = " | " + " ".join(bits)
        rows.append(f'[{a["atom_id"]}] ({a["type"]}) {a["content"]}{extra}')
    return "\n".join(rows)


def _build_prompt(title: str, menu: str, style: str | None) -> str:
    style_hint = f"\n额外风格要求：{style}。" if style else ""
    return f"""为文档《{title}》生成结构化摘要。**只能**依据下面提供的「原子清单」，每条摘要必须引用
一个或多个原子的 id（从清单里选，不得编造 id）。输出 JSON 对象，键如下，每个键对应一个数组：

{{
  "tldr":            [{{"text": "一句概述", "refs": ["atom_id", ...]}}],
  "decisions":       [{{"text": "关键决策", "refs": ["atom_id"]}}],
  "action_items":    [{{"text": "行动项", "owner": "或null", "due": "或null", "refs": ["atom_id"]}}],
  "risks_questions": [{{"text": "风险或未决问题", "refs": ["atom_id"]}}],
  "entities_terms":  [{{"text": "实体或术语：说明", "refs": ["atom_id"]}}],
  "relations":       [{{"text": "与历史/其他条目的关联，如矛盾或更新", "refs": ["atom_id"]}}]
}}

要求：
- text 与原子同语言、自洽、精炼；合并重复信息；忠于原子，不臆造。
- refs 只能取自清单里的 atom_id；每条至少一个 ref。
- 某个分节没有内容就给空数组。只输出 JSON 对象本身。{style_hint}

原子清单：
<<<
{menu}
>>>"""


def _toks(s: str) -> set[str]:
    return set(_WORD_RE.findall((s or "").lower()))


def _best_atom_ref(text: str, atoms) -> str | None:
    tt = _toks(text)
    best, best_n = None, 0
    for a in atoms:
        n = len(tt & _toks(a["content"]))
        if n > best_n:
            best, best_n = a, n
    if best is not None:
        return best["source_ref"]
    return atoms[0]["source_ref"] if atoms else None


def _valid_refs(refs, valid_ids: set[str]) -> list[str]:
    if isinstance(refs, str):
        refs = [refs]
    if not isinstance(refs, list):
        return []
    out: list[str] = []
    for r in refs:
        r = str(r).strip().strip("[]")
        r = r[4:].strip() if r.lower().startswith("ref:") else r
        if r in valid_ids and r not in out:
            out.append(r)
    return out


def _clean(v) -> str | None:
    if v is None:
        return None
    s = str(v).strip()
    return None if not s or s.lower() in ("null", "none", "n/a", "无") else s


def _render_markdown(doc, data, atoms, valid_ids, ai_map) -> tuple[str, int, int]:
    title = doc["title"] or doc["doc_id"]
    out = [
        f"# {title} — 文档摘要",
        "",
        f"> doc_id: `{doc['doc_id']}` · 源文件：{doc['path']}",
        f"> 生成：{time.strftime('%Y-%m-%d %H:%M')} · 共 {len(atoms)} 条原子",
        "",
    ]
    n_lines = n_refs = 0
    for key, heading in _SECTIONS:
        items = data.get(key) or []
        if not isinstance(items, list) or not items:
            continue
        section_lines: list[str] = []
        for it in items:
            if isinstance(it, str):
                it = {"text": it, "refs": []}
            if not isinstance(it, dict):
                continue
            text = str(it.get("text") or "").strip()
            if not text:
                continue
            refs = _valid_refs(it.get("refs"), valid_ids)
            if not refs:
                fb = _best_atom_ref(text, atoms)
                if fb:
                    refs = [fb]
            reftag = f" [ref:{' '.join(refs)}]" if refs else ""
            n_refs += len(refs)
            if key == "action_items":
                owner = _clean(it.get("owner"))
                due = _clean(it.get("due"))
                if (owner is None or due is None) and refs and refs[0] in ai_map:
                    mo, md_ = ai_map[refs[0]]
                    owner = owner or _clean(mo)
                    due = due or _clean(md_)
                meta = " · ".join(b for b in (f"owner: {owner}" if owner else "",
                                              f"due: {due}" if due else "") if b)
                metatag = f" — {meta}" if meta else ""
                section_lines.append(f"- [ ] {text}{metatag}{reftag}")
            else:
                section_lines.append(f"- {text}{reftag}")
            n_lines += 1
        if section_lines:
            out.append(f"## {heading}")
            out.extend(section_lines)
            out.append("")
    return "\n".join(out).rstrip() + "\n", n_lines, n_refs


def _fallback_data(atoms, ai_map) -> dict:
    """LLM 不可用/解析失败时，按 type 确定性分组（每条挂自身 atom_id）。"""
    data: dict[str, list] = {key: [] for key, _ in _SECTIONS}
    for a in atoms:
        section = _TYPE_TO_SECTION.get(a["type"], "tldr")
        item = {"text": a["content"], "refs": [a["atom_id"]]}
        if a["type"] == "action_item" and a["atom_id"] in ai_map:
            item["owner"], item["due"] = ai_map[a["atom_id"]]
        data[section].append(item)
    return data


# --------------------------------------------------------------------------- #
# 编排
# --------------------------------------------------------------------------- #
def summarize_document(
    con, paths: MemoryPaths, cfg: Config, llm, doc_key: str,
    *, style: str | None = None, logger: Callable[[str], None] | None = None,
) -> SummaryResult:
    doc = store.find_document(con, doc_key)
    if doc is None:
        raise SummarizeError(f"未找到文档：{doc_key}（先 `docmem ingest`，或检查 doc_id/路径）")
    doc_id = doc["doc_id"]
    atoms = store.list_atoms(con, doc_id=doc_id, limit=100000)
    if not atoms:
        raise SummarizeError(f"文档 {doc_id} 没有原子可摘要（可能 ingest 时用了 --no-llm）")
    chunks = store.list_chunks(con, doc_id)

    ai_rows = con.execute(
        "SELECT atom_id, owner, due FROM action_items WHERE doc_id=?", (doc_id,)
    ).fetchall()
    ai_map = {r["atom_id"]: (r["owner"], r["due"]) for r in ai_rows}
    valid_ids = ({a["atom_id"] for a in atoms}
                 | {a["source_ref"] for a in atoms}
                 | {c["chunk_id"] for c in chunks})

    used_fallback = True
    data: dict = {}
    if llm is not None:
        prompt = _build_prompt(doc["title"] or doc_id, _atoms_menu(atoms, ai_map), style)
        try:
            raw = llm.complete(prompt, system=_SYSTEM, max_tokens=2400, temperature=0.2)
            parsed = jsonutil.parse_json_object(raw)
            if any(isinstance(parsed.get(k), list) and parsed.get(k) for k, _ in _SECTIONS):
                data, used_fallback = parsed, False
        except Exception as e:  # LLM 失败不致命，走回退
            if logger:
                logger(f"摘要 LLM 调用失败，改用确定性回退：{type(e).__name__}: {e}")
    if used_fallback:
        data = _fallback_data(atoms, ai_map)

    md, n_lines, n_refs = _render_markdown(doc, data, atoms, valid_ids, ai_map)
    canvas = build_canvas(doc["title"] or doc_id, doc_id, chunks, atoms)

    paths.scenarios_dir.mkdir(parents=True, exist_ok=True)
    paths.canvas_dir.mkdir(parents=True, exist_ok=True)
    scen = paths.scenario_file(doc_id)
    run_id = f"{doc_id}-{int(time.time())}"
    canv = paths.canvas_file(run_id)
    scen.write_text(md, encoding="utf-8")
    canv.write_text(canvas, encoding="utf-8")

    store.set_document_status(con, doc_id, "summarized")
    con.commit()
    return SummaryResult(doc_id, doc["title"] or doc_id, scen, canv, n_lines, n_refs, used_fallback)


__all__ = [
    "SummaryResult", "summarize_document", "build_canvas",
    "parse_refs", "iter_ref_lines", "validate",
]
