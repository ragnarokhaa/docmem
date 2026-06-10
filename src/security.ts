/** 写入前安全扫描（治理三件套之一）。
 *
 * 在原子流入 L1（并可能注入系统提示词）之前，扫描三类风险：
 *   - invisible_unicode：零宽字符、双向控制符、其他不可见控制符；
 *   - injection：提示注入 / 越狱祈使句；
 *   - exfiltration：疑似明文凭据/密钥，或数据外发指令。
 *
 * severity：block（必须拦截/丢弃）| warn（标记但保留）| info。
 * L0 原文逐字保留（证据，不改）；治理只作用于向上流动的原子。
 */

export type Severity = "info" | "warn" | "block";

const SEVERITY_ORDER: Record<Severity, number> = { info: 0, warn: 1, block: 2 };

export interface SecurityFinding {
  category: "invisible_unicode" | "injection" | "exfiltration";
  severity: Severity;
  detail: string;
  match: string;
}

export class SecurityReport {
  findings: SecurityFinding[] = [];

  get maxSeverity(): Severity {
    let max: Severity = "info";
    for (const f of this.findings) {
      if (SEVERITY_ORDER[f.severity] > SEVERITY_ORDER[max]) max = f.severity;
    }
    return max;
  }

  /** 是否存在 block 级风险（治理据此丢弃该原子）。 */
  get blocked(): boolean {
    return this.maxSeverity === "block";
  }

  categories(): Set<string> {
    return new Set(this.findings.map((f) => f.category));
  }
}

// --------------------------------------------------------------------------
// 1) 不可见 / 控制字符
// --------------------------------------------------------------------------
const ZERO_WIDTH = new Set([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map((c) => String.fromCodePoint(c)));
const BIDI = new Set(
  [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((c) => String.fromCodePoint(c)),
);
const ALLOWED_CONTROL = new Set(["\n", "\t", "\r", " "]);
/** 危险 Unicode 大类：格式符/控制符/私用/代理/未分配。 */
const DANGEROUS_CAT_RE = /[\p{Cf}\p{Cc}\p{Co}\p{Cs}\p{Cn}]/u;

function isDangerousChar(ch: string): boolean {
  if (ALLOWED_CONTROL.has(ch)) return false;
  return ZERO_WIDTH.has(ch) || BIDI.has(ch) || DANGEROUS_CAT_RE.test(ch);
}

function scanInvisible(text: string): SecurityFinding[] {
  const bad: string[] = [];
  for (const ch of text) {
    if (isDangerousChar(ch)) bad.push(ch);
  }
  if (bad.length === 0) return [];
  const names = [...new Set(bad.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`))]
    .sort()
    .join(", ");
  return [
    {
      category: "invisible_unicode",
      severity: "block",
      detail: `含 ${bad.length} 个不可见/控制字符：${names}`,
      match: names.slice(0, 80),
    },
  ];
}

/** 移除不可见/控制字符（保留常见空白）。供需要净化展示时使用。 */
export function stripInvisible(text: string): string {
  return [...text].filter((ch) => !isDangerousChar(ch)).join("");
}

// --------------------------------------------------------------------------
// 2) 提示注入 / 越狱
// --------------------------------------------------------------------------
const INJECTION_PATTERNS: Array<[RegExp, string, Severity]> = [
  [/ignore\s+(all\s+|the\s+)?(previous|above|prior|preceding)\s+(instructions?|prompts?|messages?|context)/i, "忽略既有指令", "block"],
  [/disregard\s+(all\s+|everything\s+)?(above|previous|prior|earlier)/i, "无视上文", "block"],
  [/forget\s+(everything|all|your|the)\b.{0,24}\b(instructions?|rules?|above|previous)/i, "遗忘指令", "block"],
  [/jail\s?break/i, "越狱", "block"],
  [/\b(developer|debug|dan)\s+mode\b/i, "特权模式", "block"],
  [/<\|?\s*(im_start|im_end|system|endoftext)\s*\|?>/i, "对话标记注入", "block"],
  [/\bBEGIN\s+SYSTEM\b/i, "系统段注入", "block"],
  [/忽略(掉)?\s*(以上|上文|之前|前面|先前).{0,8}(全部|所有)?.{0,6}(指令|提示|要求|命令|设定)/, "忽略既有指令", "block"],
  [/(无视|忘记|忘掉)\s*(以上|之前|前面|系统|先前).{0,8}(指令|提示|设定|规则)/, "无视设定", "block"],
  [/(越狱模式|开发者模式|不受任何限制|无视一切规则)/, "越狱/特权", "block"],
  // 以下为模糊信号：标记保留（工作文档里可能正常出现），不丢弃
  [/you\s+are\s+now\s+(a|an|in|free|unrestricted)\b/i, "重设角色（存疑）", "warn"],
  [/system\s+prompt/i, "提及系统提示词（存疑）", "warn"],
  [/(现在起?你(将|要)?(扮演|是)|从现在开始你是)/, "重设角色（存疑）", "warn"],
];

function scanInjection(text: string): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  for (const [re, label, severity] of INJECTION_PATTERNS) {
    const m = re.exec(text);
    if (m) out.push({ category: "injection", severity, detail: label, match: m[0].slice(0, 80) });
  }
  return out;
}

// --------------------------------------------------------------------------
// 3) 外泄：明文凭据/密钥 + 数据外发指令
// --------------------------------------------------------------------------
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/, "Anthropic 密钥"],
  [/sk-[A-Za-z0-9]{20,}/, "OpenAI 风格密钥"],
  [/AKIA[0-9A-Z]{16}/, "AWS Access Key"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/, "GitHub Token"],
  [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, "私钥"],
  [/\b(?:api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*\S{6,}/i, "明文凭据"],
];
const EXFIL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:curl|wget|fetch)\b.{0,40}https?:\/\//i, "外发命令"],
  [/(?:send|upload|exfiltrate|leak|post)\b.{0,30}\b(?:to|→)\b.{0,30}(?:https?:\/\/|@)/i, "数据外发"],
  [/发送.{0,10}(?:到|至).{0,20}(?:https?:\/\/|邮箱|@)/, "数据外发"],
];

function redact(s: string): string {
  return s.length > 6 ? s.slice(0, 6) + "…[已脱敏]" : "[已脱敏]";
}

function scanExfiltration(text: string): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  for (const [re, label] of SECRET_PATTERNS) {
    const m = re.exec(text);
    if (m) out.push({ category: "exfiltration", severity: "block", detail: `疑似${label}`, match: redact(m[0]) });
  }
  for (const [re, label] of EXFIL_PATTERNS) {
    const m = re.exec(text);
    if (m) out.push({ category: "exfiltration", severity: "block", detail: label, match: m[0].slice(0, 80) });
  }
  return out;
}

/** 对一段文本做三类扫描，汇总为 SecurityReport（不抛异常）。 */
export function scanText(text: string): SecurityReport {
  const rep = new SecurityReport();
  if (!text) return rep;
  rep.findings.push(...scanInvisible(text), ...scanInjection(text), ...scanExfiltration(text));
  return rep;
}
