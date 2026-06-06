"""周报 / 主题摘要（方案 §4 digest）：跨文档汇总近期 L1 原子（+ 行动项）。

按时间范围（默认近 7 天，按 atom.created_at）取原子，跨文档归并出决策 / 行动项 /
风险与未决，LLM 织成可读周报；LLM 不可用时走确定性聚合回退。产物写 scenarios/digest-*.md，
每条带 [ref] 可下钻。
"""

from __future__ import annotations

import time
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

from . import store
from .config import Config
from .errors import DigestError
from .paths import MemoryPaths


@dataclass
class DigestResult:
    scope: str
    n_docs: int
    n_atoms: int
    path: Path
    content: str


_SYSTEM = "你在写跨文档工作周报。忠于给定原子、不杜撰；分主题归并，行动项标 owner/due。只输出 markdown。"
_PROMPT = """把下面跨 {ndocs} 篇文档的原子，归并成一份「{scope}」周报，分节：概览 / 关键决策 /
行动项（标 owner、due）/ 风险与未决。合并同类、点到为止。每条尽量保留其 atom_id 作为 [ref]。

原子清单（含 atom_id 与归属文档）：
<<<
{menu}
>>>"""


def _doc_titles(con) -> dict[str, str]:
    return {r["doc_id"]: (r["title"] or r["doc_id"])
            for r in con.execute("SELECT doc_id, title FROM documents").fetchall()}


def _fallback(con, atoms, titles) -> str:
    by_type = defaultdict(list)
    for a in atoms:
        by_type[a["type"]].append(a)
    out: list[str] = []

    def emit(title, items):
        if items:
            out.append(f"## {title}")
            for a in items:
                src = titles.get(a["doc_id"], a["doc_id"])
                out.append(f"- {a['content']}（{src}）[ref:{a['source_ref']}]")
            out.append("")

    out.append(f"## 概览")
    out.append(f"- 覆盖 {len({a['doc_id'] for a in atoms})} 篇文档、{len(atoms)} 条原子。")
    out.append("")
    emit("关键决策", by_type.get("decision", []))

    ai = store.list_action_items(con)
    if ai:
        out.append("## 行动项")
        for r in ai:
            meta = " · ".join(x for x in (
                f"owner {r['owner']}" if r["owner"] else "",
                f"due {r['due']}" if r["due"] else "",
                r["status"] or "") if x)
            tail = f"（{meta}）" if meta else ""
            out.append(f"- [ ] {r['content']}{tail} [ref:{r['source_ref']}]")
        out.append("")
    emit("风险与未决", by_type.get("risk", []) + by_type.get("question", []))
    return "\n".join(out).rstrip()


def digest(con, paths: MemoryPaths, cfg: Config, llm, *, scope: str = "week", since_days: int = 7) -> DigestResult:
    cutoff = int(time.time()) - since_days * 86400 if scope == "week" else 0
    atoms = con.execute(
        "SELECT * FROM atoms WHERE created_at >= ? ORDER BY doc_id, rowid", (cutoff,)
    ).fetchall()
    if not atoms:
        raise DigestError(f"范围「{scope}」内没有原子（先 ingest，或放宽范围）")

    titles = _doc_titles(con)
    doc_ids = sorted({a["doc_id"] for a in atoms})

    body = None
    if llm is not None:
        menu = "\n".join(f'[{a["atom_id"]}] ({a["type"]}) {a["content"]}' for a in atoms)[:8000]
        try:
            raw = llm.complete(_PROMPT.format(ndocs=len(doc_ids), scope=scope, menu=menu),
                               system=_SYSTEM, max_tokens=1600, temperature=0.3)
            if raw.strip():
                body = raw.strip()
        except Exception:
            pass
    if body is None:
        body = _fallback(con, atoms, titles)

    header = (f"# 周报 / 摘要（{scope}）\n\n"
              f"> 覆盖 {len(doc_ids)} 篇文档、{len(atoms)} 条原子 · 生成 "
              f"{time.strftime('%Y-%m-%d %H:%M')}\n")
    content = header + "\n" + body + "\n"

    paths.scenarios_dir.mkdir(parents=True, exist_ok=True)
    out = paths.scenarios_dir / f"digest-{time.strftime('%Y%m%d-%H%M%S')}.md"
    out.write_text(content, encoding="utf-8")
    return DigestResult(scope, len(doc_ids), len(atoms), out, content)


__all__ = ["DigestResult", "digest"]
