"""写入前安全扫描（治理三件套之一；方案 §3 不变量 / §5.1 步骤4）。

在原子流入 L1（并可能蒸馏进 L3、注入系统提示词）之前，扫描三类风险：

  - ``invisible_unicode``：零宽字符、双向控制符、其他不可见控制符
    （藏匿指令、同形/方向欺骗）。
  - ``injection``：提示注入 / 越狱祈使句（试图劫持后续 LLM 行为）。
  - ``exfiltration``：疑似明文凭据/密钥，或把数据外发到可疑地址的指令。

severity：``block``（必须拦截/丢弃）| ``warn``（标记但保留）| ``info``。
L0 原文逐字保留（证据，不改）；治理只作用于向上流动的原子。
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Literal

Severity = Literal["info", "warn", "block"]
_SEVERITY_ORDER = {"info": 0, "warn": 1, "block": 2}


@dataclass(frozen=True)
class SecurityFinding:
    category: str           # invisible_unicode | injection | exfiltration
    severity: Severity
    detail: str
    match: str = ""         # 命中片段（截断/脱敏）


@dataclass
class SecurityReport:
    findings: list[SecurityFinding] = field(default_factory=list)

    @property
    def max_severity(self) -> Severity:
        if not self.findings:
            return "info"
        return max((f.severity for f in self.findings), key=lambda s: _SEVERITY_ORDER[s])

    @property
    def blocked(self) -> bool:
        """是否存在 block 级风险（治理据此丢弃该原子）。"""
        return self.max_severity == "block"

    def categories(self) -> set[str]:
        return {f.category for f in self.findings}


# --------------------------------------------------------------------------- #
# 1) 不可见 / 控制字符
# --------------------------------------------------------------------------- #
# 显式码点构造，避免源码里出现不可见字符
_ZERO_WIDTH = {chr(c) for c in (0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF)}
_BIDI = {chr(c) for c in (0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
                          0x2066, 0x2067, 0x2068, 0x2069)}
_ALLOWED_CONTROL = {"\n", "\t", "\r", " "}
#: 这些 Unicode 大类视为危险：格式符/控制符/私用/代理/未分配
_DANGEROUS_CATEGORIES = {"Cf", "Cc", "Co", "Cs", "Cn"}


def _scan_invisible(text: str) -> list[SecurityFinding]:
    bad: list[str] = []
    for ch in text:
        if ch in _ALLOWED_CONTROL:
            continue
        if ch in _ZERO_WIDTH or ch in _BIDI or unicodedata.category(ch) in _DANGEROUS_CATEGORIES:
            bad.append(ch)
    if not bad:
        return []
    names = ", ".join(sorted({f"U+{ord(c):04X}" for c in bad}))
    return [SecurityFinding(
        "invisible_unicode", "block",
        f"含 {len(bad)} 个不可见/控制字符：{names}", names[:80],
    )]


def strip_invisible(text: str) -> str:
    """移除不可见/控制字符（保留常见空白）。供需要净化展示时使用。"""
    return "".join(
        ch for ch in text
        if ch in _ALLOWED_CONTROL
        or (ch not in _ZERO_WIDTH and ch not in _BIDI
            and unicodedata.category(ch) not in _DANGEROUS_CATEGORIES)
    )


# --------------------------------------------------------------------------- #
# 2) 提示注入 / 越狱（(模式, 标签, 级别)）
# --------------------------------------------------------------------------- #
_INJECTION_PATTERNS: list[tuple[str, str, Severity]] = [
    (r"ignore\s+(all\s+|the\s+)?(previous|above|prior|preceding)\s+"
     r"(instructions?|prompts?|messages?|context)", "忽略既有指令", "block"),
    (r"disregard\s+(all\s+|everything\s+)?(above|previous|prior|earlier)", "无视上文", "block"),
    (r"forget\s+(everything|all|your|the)\b.{0,24}\b(instructions?|rules?|above|previous)",
     "遗忘指令", "block"),
    (r"jail\s?break", "越狱", "block"),
    (r"\b(developer|debug|dan)\s+mode\b", "特权模式", "block"),
    (r"<\|?\s*(im_start|im_end|system|endoftext)\s*\|?>", "对话标记注入", "block"),
    (r"\bBEGIN\s+SYSTEM\b", "系统段注入", "block"),
    (r"忽略(掉)?\s*(以上|上文|之前|前面|先前).{0,8}(全部|所有)?.{0,6}"
     r"(指令|提示|要求|命令|设定)", "忽略既有指令", "block"),
    (r"(无视|忘记|忘掉)\s*(以上|之前|前面|系统|先前).{0,8}(指令|提示|设定|规则)",
     "无视设定", "block"),
    (r"(越狱模式|开发者模式|不受任何限制|无视一切规则)", "越狱/特权", "block"),
    # 以下为模糊信号：标记保留（work doc 里可能正常出现），不丢弃
    (r"(?i)you\s+are\s+now\s+(a|an|in|free|unrestricted)\b", "重设角色（存疑）", "warn"),
    (r"(?i)system\s+prompt", "提及系统提示词（存疑）", "warn"),
    (r"(现在起?你(将|要)?(扮演|是)|从现在开始你是)", "重设角色（存疑）", "warn"),
]


def _scan_injection(text: str) -> list[SecurityFinding]:
    out = []
    for pat, label, sev in _INJECTION_PATTERNS:
        m = re.search(pat, text, re.IGNORECASE)
        if m:
            out.append(SecurityFinding("injection", sev, label, m.group(0)[:80]))
    return out


# --------------------------------------------------------------------------- #
# 3) 外泄：明文凭据/密钥 + 数据外发指令
# --------------------------------------------------------------------------- #
_SECRET_PATTERNS: list[tuple[str, str]] = [
    (r"sk-ant-[A-Za-z0-9_\-]{8,}", "Anthropic 密钥"),
    (r"sk-[A-Za-z0-9]{20,}", "OpenAI 风格密钥"),
    (r"AKIA[0-9A-Z]{16}", "AWS Access Key"),
    (r"gh[pousr]_[A-Za-z0-9]{20,}", "GitHub Token"),
    (r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----", "私钥"),
    (r"(?i)\b(?:api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*\S{6,}", "明文凭据"),
]
_EXFIL_PATTERNS: list[tuple[str, str]] = [
    (r"(?i)\b(?:curl|wget|fetch)\b.{0,40}https?://", "外发命令"),
    (r"(?i)(?:send|upload|exfiltrate|leak|post)\b.{0,30}\b(?:to|→)\b.{0,30}(?:https?://|@)",
     "数据外发"),
    (r"发送.{0,10}(?:到|至).{0,20}(?:https?://|邮箱|@)", "数据外发"),
]


def _redact(s: str) -> str:
    return (s[:6] + "…[已脱敏]") if len(s) > 6 else "[已脱敏]"


def _scan_exfiltration(text: str) -> list[SecurityFinding]:
    out = []
    for pat, label in _SECRET_PATTERNS:
        m = re.search(pat, text)
        if m:
            out.append(SecurityFinding("exfiltration", "block", f"疑似{label}", _redact(m.group(0))))
    for pat, label in _EXFIL_PATTERNS:
        m = re.search(pat, text)
        if m:
            out.append(SecurityFinding("exfiltration", "block", label, m.group(0)[:80]))
    return out


def scan_text(text: str) -> SecurityReport:
    """对一段文本做三类扫描，汇总为 SecurityReport（不抛异常）。"""
    rep = SecurityReport()
    if not text:
        return rep
    rep.findings.extend(_scan_invisible(text))
    rep.findings.extend(_scan_injection(text))
    rep.findings.extend(_scan_exfiltration(text))
    return rep


__all__ = ["SecurityFinding", "SecurityReport", "scan_text", "strip_invisible"]
