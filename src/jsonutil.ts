/** 鲁棒 JSON 解析：从 LLM 自由文本里取出 JSON 数组 / 对象。
 *
 * 实测镜像模型常把 JSON 包在 ```json 围栏里、前后带解释、甚至被 max_tokens 截断。
 * 统一在这里宽进：去围栏 → 括号配对截取首个完整结构 → 截断补闭合兜底。
 */

function stripFences(s: string): string {
  return s.trim().replace(/^```(?:json|JSON)?\s*/, "").replace(/\s*```$/, "").trim();
}

/** 从首个 openCh 起，按括号配对返回首个完整片段（忽略字符串内括号）。
 * 未闭合（截断）时返回从 openCh 到末尾的片段，交由调用方补闭合兜底。 */
function extractBalanced(s: string, openCh: string, closeCh: string): string | null {
  const start = s.indexOf(openCh);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === openCh) depth++;
      else if (c === closeCh) {
        depth--;
        if (depth === 0) return s.slice(start, i + 1);
      }
    }
  }
  return s.slice(start);
}

/** 取出首个 JSON 数组；失败返回 []。 */
export function parseJsonArray(raw: string): unknown[] {
  if (!raw) return [];
  const frag = extractBalanced(stripFences(raw), "[", "]");
  if (frag == null) return [];
  for (const cand of [frag, frag + "]", frag + "}]"]) {
    try {
      const data = JSON.parse(cand);
      return Array.isArray(data) ? data : [];
    } catch {
      continue;
    }
  }
  return [];
}

/** 取出首个 JSON 对象；失败返回 {}。 */
export function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw) return {};
  const frag = extractBalanced(stripFences(raw), "{", "}");
  if (frag == null) return {};
  for (const cand of [frag, frag + "}", frag + '"}', frag + "]}"]) {
    try {
      const data = JSON.parse(cand);
      return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    } catch {
      continue;
    }
  }
  return {};
}
