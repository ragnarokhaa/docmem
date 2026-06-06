"""鲁棒 JSON 解析：从 LLM 自由文本里取出 JSON 数组 / 对象。

实测镜像模型常把 JSON 包在 ```json 围栏里、前后带解释、甚至被 max_tokens 截断。
统一在这里宽进：去围栏 → 括号配对截取首个完整结构 → 截断补闭合兜底。
"""

from __future__ import annotations

import json
import re

_FENCE_HEAD = re.compile(r"^```(?:json|JSON)?\s*")
_FENCE_TAIL = re.compile(r"\s*```$")


def _strip_fences(s: str) -> str:
    s = s.strip()
    s = _FENCE_HEAD.sub("", s)
    s = _FENCE_TAIL.sub("", s)
    return s.strip()


def _extract_balanced(s: str, open_ch: str, close_ch: str) -> str | None:
    """从首个 open_ch 起，按括号配对返回首个完整片段（忽略字符串内括号）。

    未闭合（截断）时返回从 open_ch 到末尾的片段，交由调用方补闭合兜底。
    """
    start = s.find(open_ch)
    if start < 0:
        return None
    depth = 0
    in_str = False
    esc = False
    for i in range(start, len(s)):
        c = s[i]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
        else:
            if c == '"':
                in_str = True
            elif c == open_ch:
                depth += 1
            elif c == close_ch:
                depth -= 1
                if depth == 0:
                    return s[start:i + 1]
    return s[start:]


def parse_json_array(raw: str) -> list:
    """取出首个 JSON 数组；失败返回 []。"""
    if not raw:
        return []
    frag = _extract_balanced(_strip_fences(raw), "[", "]")
    if frag is None:
        return []
    for cand in (frag, frag + "]", frag + "}]"):
        try:
            data = json.loads(cand)
            return data if isinstance(data, list) else []
        except Exception:
            continue
    return []


def parse_json_object(raw: str) -> dict:
    """取出首个 JSON 对象；失败返回 {}。"""
    if not raw:
        return {}
    frag = _extract_balanced(_strip_fences(raw), "{", "}")
    if frag is None:
        return {}
    for cand in (frag, frag + "}", frag + '"}', frag + ']}'):
        try:
            data = json.loads(cand)
            return data if isinstance(data, dict) else {}
        except Exception:
            continue
    return {}


__all__ = ["parse_json_array", "parse_json_object"]
