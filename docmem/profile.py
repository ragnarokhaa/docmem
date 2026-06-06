"""L3 冻结顶层：蒸馏 + 容量治理 + 版本化 + 手改（方案 §5.3 / Hermes 治理）。

``MEMORY.md``（环境/术语/项目/约定/SOP，上限 ``memory_char_limit``）与
``USER.md``（用户身份/偏好/雷区，上限 ``user_char_limit``）：

  - **distill**：从近期 L1 原子蒸馏稳定可复用内容（LLM；失败回退确定性分组）。
  - **容量治理**：用量超 ``consolidate_threshold`` 先去重/合并；**字符上限是硬约束**
    （``_enforce_capacity`` 保证写入内容恒 ≤ 上限）；每次写入前把旧内容快照进
    ``profile_versions``（可回滚）。
  - **frozen_snapshot**：渲染成带用量头部的冻结快照，供会话开始注入系统提示词。
  - **memory_op**：Hermes 式 add/replace/remove，用唯一子串匹配定位条目。
"""

from __future__ import annotations

import time
from dataclasses import dataclass

from . import jsonutil, store
from .config import Config
from .errors import ProfileError
from .paths import MemoryPaths

_TARGETS = ("memory", "user")


def _file(paths: MemoryPaths, target: str):
    return paths.memory_md if target == "memory" else paths.user_md


def _limit(cfg: Config, target: str) -> int:
    return cfg.profile.memory_char_limit if target == "memory" else cfg.profile.user_char_limit


def read_text(paths: MemoryPaths, target: str) -> str:
    try:
        return _file(paths, target).read_text("utf-8")
    except OSError:
        return ""


@dataclass
class WriteResult:
    target: str
    chars: int
    limit: int
    version: int | None
    truncated: bool

    @property
    def pct(self) -> float:
        return (self.chars / self.limit * 100.0) if self.limit else 0.0


# --------------------------------------------------------------------------- #
# 容量 / 去重
# --------------------------------------------------------------------------- #
def _enforce_capacity(content: str, limit: int) -> str:
    """硬约束：返回内容长度恒 ≤ limit（先整行从尾部丢弃，单行仍超则硬截断）。"""
    content = content.strip("\n")
    if len(content) <= limit:
        return content
    lines = content.split("\n")
    while lines and len("\n".join(lines)) > limit:
        lines.pop()
    capped = "\n".join(lines)
    return capped if len(capped) <= limit else capped[:limit]


def _dedup_lines(lines: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for ln in lines:
        key = ln.strip()
        if not key:
            if out and out[-1] == "":
                continue
            out.append("")
            continue
        if key in seen:
            continue
        seen.add(key)
        out.append(ln)
    return out


_COMPRESS_SYSTEM = "你在压缩 Agent 的长期记忆：保留稳定可复用要点、合并同类、去重，控制在字数上限内。只输出压缩后的 markdown。"


def _consolidate(content: str, limit: int, cfg: Config, llm=None) -> str:
    """超限时治理：去重 → （可选 LLM 压缩）→ 硬约束兜底。"""
    if len(content) <= limit:
        return content
    deduped = "\n".join(_dedup_lines(content.split("\n"))).strip("\n")
    if len(deduped) <= limit:
        return deduped
    if llm is not None:
        target_len = int(limit * cfg.profile.consolidate_threshold)
        try:
            out = llm.complete(
                f"把下面的长期记忆压缩到 {target_len} 字以内，保留要点、合并同类、去重：\n\n{deduped}",
                system=_COMPRESS_SYSTEM, max_tokens=1500, temperature=0.2,
            ).strip()
            if out and len(out) <= limit:
                return out
        except Exception:
            pass
    return _enforce_capacity(deduped, limit)


# --------------------------------------------------------------------------- #
# 写入（快照 + 硬约束）
# --------------------------------------------------------------------------- #
def write_profile(con, paths: MemoryPaths, cfg: Config, target: str, content: str, reason: str) -> WriteResult:
    if target not in _TARGETS:
        raise ProfileError(f"未知 target：{target}（memory|user）")
    limit = _limit(cfg, target)
    old = read_text(paths, target)
    capped = _enforce_capacity(content, limit)
    version = None
    if capped != old.strip("\n"):
        cur = con.execute(
            "INSERT INTO profile_versions(target, snapshot, reason, ts) VALUES(?,?,?,?)",
            (target, old, reason, int(time.time())),
        )
        version = cur.lastrowid
        _file(paths, target).write_text(capped, encoding="utf-8")
        con.commit()
    return WriteResult(target, len(capped), limit, version,
                       truncated=len(content.strip("\n")) > len(capped))


def rollback(con, paths: MemoryPaths, cfg: Config, target: str, *, ver: int | None = None) -> WriteResult:
    """回滚到某个（默认最新）历史快照；回滚本身也会留一条版本，故可再回滚。"""
    if ver is None:
        row = con.execute(
            "SELECT ver, snapshot FROM profile_versions WHERE target=? ORDER BY ver DESC LIMIT 1",
            (target,),
        ).fetchone()
    else:
        row = con.execute(
            "SELECT ver, snapshot FROM profile_versions WHERE target=? AND ver=?", (target, ver)
        ).fetchone()
    if row is None:
        raise ProfileError(f"{target} 无可回滚版本")
    return write_profile(con, paths, cfg, target, row["snapshot"] or "", f"rollback→ver{row['ver']}")


# --------------------------------------------------------------------------- #
# 用量 / 冻结快照
# --------------------------------------------------------------------------- #
def usage(paths: MemoryPaths, cfg: Config) -> dict[str, dict]:
    out = {}
    for t in _TARGETS:
        chars = len(read_text(paths, t).strip("\n"))
        lim = _limit(cfg, t)
        out[t] = {"chars": chars, "limit": lim, "pct": (chars / lim * 100.0 if lim else 0.0)}
    return out


def frozen_snapshot(paths: MemoryPaths, cfg: Config) -> str:
    """渲染 L3 冻结快照（带用量头部）；空则返回空串。"""
    parts = []
    for t, fname in (("memory", "MEMORY.md"), ("user", "USER.md")):
        txt = read_text(paths, t).strip()
        if not txt:
            continue
        lim = _limit(cfg, t)
        parts.append(f"## {fname}（用量 {len(txt)}/{lim}，{len(txt) / lim * 100:.0f}%）\n{txt}")
    return "\n\n".join(parts)


# --------------------------------------------------------------------------- #
# 蒸馏
# --------------------------------------------------------------------------- #
_DISTILL_SYSTEM = "你在维护 Agent 的长期记忆。只输出 JSON，提炼稳定、可复用、跨文档的要点，不堆砌一次性细节。"
_DISTILL_PROMPT = """根据「原子清单」与「现有记忆」，更新两份长期记忆，输出 JSON 对象：
{{"memory": ["条目", ...], "user": ["条目", ...]}}

- memory（合计 ≤{mlim} 字）：环境/约定、术语表、反复出现的项目与实体、文档与摘要 SOP —— 稳定、可复用。
- user（合计 ≤{ulim} 字）：用户身份、偏好的摘要格式/长度/语言、雷区 —— 仅在原子里确有依据时写。
- 合并同类、去重、丢弃一次性细节；条目精炼。只输出 JSON 对象。

现有 memory：<<<{mem}>>>
现有 user：<<<{usr}>>>
原子清单：
<<<
{menu}
>>>"""


def _render_bullets(items) -> str:
    return "\n".join(f"- {str(x).strip()}" for x in items if str(x).strip())


def _fallback_distill(atoms, cur_mem: str, cur_usr: str) -> tuple[str, str]:
    mem_new, usr_new = [], []
    for a in atoms:
        c = (a["content"] or "").strip()
        if not c:
            continue
        if a["type"] in ("term", "entity", "decision"):
            mem_new.append(f"- {c}")
        elif a["type"] == "preference":
            usr_new.append(f"- {c}")
    mem = "\n".join(_dedup_lines((cur_mem.strip() + "\n" + "\n".join(mem_new)).split("\n"))).strip()
    usr = "\n".join(_dedup_lines((cur_usr.strip() + "\n" + "\n".join(usr_new)).split("\n"))).strip()
    return mem, usr


def distill(con, paths: MemoryPaths, cfg: Config, llm, *, recent: int = 200, reason: str = "distill") -> tuple[WriteResult, WriteResult]:
    atoms = store.list_atoms(con, limit=recent)
    if not atoms:
        raise ProfileError("没有原子可蒸馏（先 `docmem ingest`）")
    mlim, ulim = _limit(cfg, "memory"), _limit(cfg, "user")
    cur_mem, cur_usr = read_text(paths, "memory"), read_text(paths, "user")

    mem = usr = None
    if llm is not None:
        try:
            raw = llm.complete(
                _DISTILL_PROMPT.format(mlim=mlim, ulim=ulim, mem=cur_mem, usr=cur_usr,
                                       menu="\n".join(f'({a["type"]}) {a["content"]}' for a in atoms[:recent])),
                system=_DISTILL_SYSTEM, max_tokens=2000, temperature=0.2,
            )
            obj = jsonutil.parse_json_object(raw)
            if isinstance(obj.get("memory"), list):
                mem = _render_bullets(obj["memory"])
            if isinstance(obj.get("user"), list):
                usr = _render_bullets(obj["user"])
        except Exception:
            pass
    if mem is None or usr is None:
        fmem, fusr = _fallback_distill(atoms, cur_mem, cur_usr)
        mem = fmem if mem is None else mem
        usr = fusr if usr is None else usr

    mem = _consolidate(mem, mlim, cfg, llm)
    usr = _consolidate(usr, ulim, cfg, llm)
    return (write_profile(con, paths, cfg, "memory", mem, reason),
            write_profile(con, paths, cfg, "user", usr, reason))


# --------------------------------------------------------------------------- #
# Hermes 式手改：add / replace / remove
# --------------------------------------------------------------------------- #
def memory_op(con, paths: MemoryPaths, cfg: Config, action: str, target: str,
              *, text: str | None = None, match: str | None = None, reason: str | None = None) -> WriteResult:
    if target not in _TARGETS:
        raise ProfileError(f"未知 target：{target}（memory|user）")
    action = action.lower()
    lines = read_text(paths, target).split("\n")
    lines = [ln for ln in lines if ln.strip() or True]  # 保留结构

    if action == "add":
        if not (text and text.strip()):
            raise ProfileError("add 需要非空 text")
        lines.append(f"- {text.strip()}")
    elif action in ("replace", "remove"):
        if not (match and match.strip()):
            raise ProfileError(f"{action} 需要唯一子串 match")
        idxs = [i for i, ln in enumerate(lines) if match in ln]
        if not idxs:
            raise ProfileError(f"未匹配到包含 {match!r} 的条目")
        if len(idxs) > 1:
            raise ProfileError(f"{match!r} 匹配到 {len(idxs)} 条，请用更唯一的子串")
        i = idxs[0]
        if action == "replace":
            if not (text and text.strip()):
                raise ProfileError("replace 需要新 text")
            lines[i] = f"- {text.strip()}"
        else:
            lines.pop(i)
    else:
        raise ProfileError(f"未知 action：{action}（add|replace|remove）")

    new_content = "\n".join(_dedup_lines(lines)).strip()
    return write_profile(con, paths, cfg, target, new_content, reason or f"memory.{action}")


__all__ = [
    "WriteResult", "read_text", "write_profile", "rollback",
    "usage", "frozen_snapshot", "distill", "memory_op",
]
