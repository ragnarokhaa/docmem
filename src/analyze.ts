/** 文本分析原语：token 估算 + FTS 分词。
 *
 * 为什么自己分词：`*_fts` 用常规 FTS5 表，写入路径要在基表逐字原文之外、再存一份
 * 「分词后」的可索引形式：
 *   - 中文：Intl.Segmenter（Node 自带 ICU 词典分词，替代 Python 版的 jieba，零依赖）
 *     切词后用空格连接，unicode61 即按空格切出词；
 *   - 英文：原样交给 unicode61（自带小写化与按空白/标点切分）。
 * 查询侧用同样的切词，保证 MATCH 命中。
 *
 * token 估算：用「英文词/数字串 + 单个 CJK 字」计数近似，足够用于 chunk 尺寸控制。
 */

const CJK = "\\u3400-\\u9FFF\\uF900-\\uFAFF\\u{20000}-\\u{2FFFF}";
const TOKEN_RE = new RegExp(`[A-Za-z0-9_]+|[${CJK}]`, "gu");
const TOKEN_TEST_RE = new RegExp(`[A-Za-z0-9_]|[${CJK}]`, "u");
const CJK_RE = new RegExp(`[${CJK}]`, "gu");

let segmenter: Intl.Segmenter | null | undefined;

function getSegmenter(): Intl.Segmenter | null {
  if (segmenter !== undefined) return segmenter;
  try {
    segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  } catch {
    segmenter = null; // 无 ICU 的精简 Node 构建
  }
  return segmenter;
}

/** 近似 token 数：英文词/数字串各 1，CJK 每字 1。 */
export function countTokens(text: string): number {
  if (!text) return 0;
  return [...text.matchAll(TOKEN_RE)].length;
}

/** 按语言切词；中文用 Intl.Segmenter（不可用则回退「词 + 单字」）。 */
export function segment(text: string, language: string): string[] {
  if (language.toLowerCase().startsWith("en")) {
    return [...text.matchAll(TOKEN_RE)].map((m) => m[0]);
  }
  const seg = getSegmenter();
  if (seg == null) {
    return [...text.matchAll(TOKEN_RE)].map((m) => m[0]);
  }
  const out: string[] = [];
  for (const s of seg.segment(text)) {
    const w = s.segment.trim();
    if (w) out.push(w);
  }
  return out;
}

/** 把原文转成 `*_fts` 里要存的「分词后」可索引串。
 * en：原样返回（交给 unicode61）。zh：分词后空格连接；无分词器时在 CJK 字间插空格。 */
export function ftsTokenize(text: string, language = "zh"): string {
  if (!text || !text.trim()) return "";
  if (language.toLowerCase().startsWith("en")) return text;
  const seg = getSegmenter();
  if (seg == null) {
    return text.replace(CJK_RE, (m) => ` ${m} `);
  }
  return segment(text, language).join(" ");
}

/** 把自然语言查询转成 FTS5 MATCH 表达式（去重词的 OR 连接，带引号转义）。
 * 返回 null 表示没有可检索的词（调用方应据此返回空结果，避免 MATCH 语法错误）。 */
export function ftsQuery(text: string, language = "zh"): string | null {
  const seen: string[] = [];
  for (let t of segment(text ?? "", language)) {
    t = t.trim();
    if (t && TOKEN_TEST_RE.test(t) && !seen.includes(t)) seen.push(t);
  }
  if (seen.length === 0) return null;
  return seen.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
}

/** 治理/冲突检测用的相似度词集：分词 + 小写 + 仅保留可索引词。 */
export function simTokens(text: string, language = "zh"): Set<string> {
  const out = new Set<string>();
  for (const t of segment(text ?? "", language)) {
    const w = t.trim().toLowerCase();
    if (w && TOKEN_TEST_RE.test(w)) out.add(w);
  }
  return out;
}

/** 词集 Jaccard 相似度 ∈ [0,1]。 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
