/** Summarize：从 L1 原子产出 L2 文档摘要 + Mermaid 画布。
 *
 * 产物：
 *   - scenarios/<doc_id>.md：结构化摘要，每条都带可解析的 [ref:<id>]；
 *   - canvas/<run_id>.mmd：Mermaid 大纲画布，节点标签内含真实 ref。
 *
 * 不变量保证：渲染时对每条 bullet 校验 ref——LLM 给的 ref 必须命中本文档的
 * atom_id/chunk_id 才保留；若一条没有有效 ref，用 token 重叠兜底挂上最相关
 * 原子的 source_ref。LLM 失败时回退到确定性分组摘要。
 */

import * as fs from "node:fs";

import type { Config } from "./config.js";
import { SummarizeError } from "./errors.js";
import { parseJsonObject } from "./jsonutil.js";
import type { LLMLike } from "./llm.js";
import type { MemoryPaths } from "./paths.js";
import * as store from "./store.js";
import type { AtomRow, ChunkRow, DB, DocumentRow } from "./store.js";

const SECTIONS: Array<[string, string]> = [
  ["tldr", "TL;DR"],
  ["decisions", "关键决策"],
  ["action_items", "行动项"],
  ["risks_questions", "风险与未决"],
  ["entities_terms", "实体与术语"],
  ["relations", "与历史的关联"],
];

const TYPE_TO_SECTION: Record<string, string> = {
  decision: "decisions",
  action_item: "action_items",
  risk: "risks_questions",
  question: "risks_questions",
  entity: "entities_terms",
  term: "entities_terms",
  fact: "tldr",
  preference: "tldr",
};

const REF_RE = /\[ref:([^\]]+)\]/g;
const WORD_RE = /[A-Za-z0-9_]+|[㐀-鿿豈-﫿]/gu;

const SYSTEM = "你是严谨的文档摘要器。只输出 JSON，忠于给定原子、不杜撰、不解释。";

type AiMap = Map<string, [string | null, string | null]>;
type SectionItem = { text: string; refs?: unknown; owner?: unknown; due?: unknown };

export interface SummaryResult {
  docId: string;
  title: string;
  scenarioPath: string;
  canvasPath: string;
  nLines: number;
  nRefs: number;
  usedFallback: boolean;
}

// --------------------------------------------------------------------------
// ref 解析 / 校验
// --------------------------------------------------------------------------

/** 从一段文本里取出所有 [ref:a b c] 内的 id。 */
export function parseRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(REF_RE)) {
    out.push(...m[1].split(/\s+/).filter(Boolean));
  }
  return out;
}

/** 产出摘要里每条 bullet 行 [line, refs]。 */
export function iterRefLines(md: string): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  for (const line of md.split("\n")) {
    if (line.trimStart().startsWith("- ")) out.push([line, parseRefs(line)]);
  }
  return out;
}

/** 返回 [bullet 总数, 带 ref 的条数, 无法 drill 解析的 ref 列表]。 */
export function validate(con: DB, md: string): [number, number, string[]] {
  const lines = iterRefLines(md);
  const withRef = lines.filter(([, refs]) => refs.length > 0).length;
  const unresolved: string[] = [];
  for (const [, refs] of lines) {
    for (const r of refs) {
      if (store.drillDown(con, r) == null) unresolved.push(r);
    }
  }
  return [lines.length, withRef, unresolved];
}

// --------------------------------------------------------------------------
// Mermaid 画布
// --------------------------------------------------------------------------

function nodeId(ref: string): string {
  return "n_" + ref.replace(/[^0-9A-Za-z]/g, "_");
}

/** Mermaid 节点标签安全化：去引号/方括号/竖线/换行。 */
function esc(label: string): string {
  return label
    .replaceAll('"', "'")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replaceAll("|", "/")
    .replaceAll("\n", " ")
    .trim()
    .slice(0, 60);
}

/** 构建 Mermaid 画布：doc → chunk → atom，节点标签含真实 ref（可 grep+下钻）。 */
export function buildCanvas(title: string, docId: string, chunks: ChunkRow[], atoms: AtomRow[]): string {
  const byChunk = new Map<string, AtomRow[]>();
  for (const a of atoms) {
    const list = byChunk.get(a.chunk_id) ?? [];
    list.push(a);
    byChunk.set(a.chunk_id, list);
  }
  const chunkHead = new Map<string, string>();
  for (const c of chunks) {
    const t = (c.text ?? "").trim();
    chunkHead.set(c.chunk_id, t ? t.split("\n")[0] : c.chunk_id);
  }

  const lines = [
    "%% docmem L2 画布：节点标签含真实 ref，可 `docmem drill-down <ref>` 下钻",
    "graph TD",
    `  doc["${esc(title || docId)}"]`,
  ];
  for (const [cid, alist] of byChunk) {
    const cnode = nodeId(cid);
    lines.push(`  doc --> ${cnode}["${esc(cid + " · " + (chunkHead.get(cid) ?? ""))}"]`);
    for (const a of alist) {
      lines.push(`  ${cnode} --> ${nodeId(a.atom_id)}["${esc(`${a.atom_id} · ${a.type}: ${a.content}`)}"]`);
    }
  }
  return lines.join("\n") + "\n";
}

// --------------------------------------------------------------------------
// LLM 提示 + 渲染
// --------------------------------------------------------------------------

function atomsMenu(atoms: AtomRow[], aiMap: AiMap): string {
  return atoms
    .map((a) => {
      let extra = "";
      if (a.type === "action_item" && aiMap.has(a.atom_id)) {
        const [owner, due] = aiMap.get(a.atom_id)!;
        const bits = [owner ? `owner=${owner}` : "", due ? `due=${due}` : ""].filter(Boolean);
        if (bits.length) extra = " | " + bits.join(" ");
      }
      return `[${a.atom_id}] (${a.type}) ${a.content}${extra}`;
    })
    .join("\n");
}

function buildPrompt(title: string, menu: string, style: string | null): string {
  const styleHint = style ? `\n额外风格要求：${style}。` : "";
  return `为文档《${title}》生成结构化摘要。**只能**依据下面提供的「原子清单」，每条摘要必须引用
一个或多个原子的 id（从清单里选，不得编造 id）。输出 JSON 对象，键如下，每个键对应一个数组：

{
  "tldr":            [{"text": "一句概述", "refs": ["atom_id", ...]}],
  "decisions":       [{"text": "关键决策", "refs": ["atom_id"]}],
  "action_items":    [{"text": "行动项", "owner": "或null", "due": "或null", "refs": ["atom_id"]}],
  "risks_questions": [{"text": "风险或未决问题", "refs": ["atom_id"]}],
  "entities_terms":  [{"text": "实体或术语：说明", "refs": ["atom_id"]}],
  "relations":       [{"text": "与历史/其他条目的关联，如矛盾或更新", "refs": ["atom_id"]}]
}

要求：
- text 与原子同语言、自洽、精炼；合并重复信息；忠于原子，不臆造。
- refs 只能取自清单里的 atom_id；每条至少一个 ref。
- 某个分节没有内容就给空数组。只输出 JSON 对象本身。${styleHint}

原子清单：
<<<
${menu}
>>>`;
}

function toks(s: string): Set<string> {
  return new Set([...(s ?? "").toLowerCase().matchAll(WORD_RE)].map((m) => m[0]));
}

function bestAtomRef(text: string, atoms: AtomRow[]): string | null {
  const tt = toks(text);
  let best: AtomRow | null = null;
  let bestN = 0;
  for (const a of atoms) {
    let n = 0;
    for (const w of toks(a.content)) if (tt.has(w)) n++;
    if (n > bestN) {
      best = a;
      bestN = n;
    }
  }
  if (best != null) return best.source_ref;
  return atoms.length ? atoms[0].source_ref : null;
}

function validRefs(refs: unknown, validIds: Set<string>): string[] {
  let list: unknown[];
  if (typeof refs === "string") list = [refs];
  else if (Array.isArray(refs)) list = refs;
  else return [];
  const out: string[] = [];
  for (const raw of list) {
    let r = String(raw).trim().replace(/^\[|\]$/g, "");
    if (r.toLowerCase().startsWith("ref:")) r = r.slice(4).trim();
    if (validIds.has(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

function clean(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return !s || ["null", "none", "n/a", "无"].includes(s.toLowerCase()) ? null : s;
}

function renderMarkdown(
  doc: DocumentRow,
  data: Record<string, unknown>,
  atoms: AtomRow[],
  validIds: Set<string>,
  aiMap: AiMap,
): [string, number, number] {
  const title = doc.title || doc.doc_id;
  const ts = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${ts.getFullYear()}-${pad(ts.getMonth() + 1)}-${pad(ts.getDate())} ${pad(ts.getHours())}:${pad(ts.getMinutes())}`;
  const out: string[] = [
    `# ${title} — 文档摘要`,
    "",
    `> doc_id: \`${doc.doc_id}\` · 源文件：${doc.path}`,
    `> 生成：${stamp} · 共 ${atoms.length} 条原子`,
    "",
  ];
  let nLines = 0;
  let nRefs = 0;
  for (const [key, heading] of SECTIONS) {
    const items = data[key];
    if (!Array.isArray(items) || items.length === 0) continue;
    const sectionLines: string[] = [];
    for (let it of items) {
      if (typeof it === "string") it = { text: it, refs: [] };
      if (it == null || typeof it !== "object") continue;
      const item = it as SectionItem;
      const text = String(item.text ?? "").trim();
      if (!text) continue;
      let refs = validRefs(item.refs, validIds);
      if (refs.length === 0) {
        const fb = bestAtomRef(text, atoms);
        if (fb) refs = [fb];
      }
      const reftag = refs.length ? ` [ref:${refs.join(" ")}]` : "";
      nRefs += refs.length;
      if (key === "action_items") {
        let owner = clean(item.owner);
        let due = clean(item.due);
        if ((owner == null || due == null) && refs.length && aiMap.has(refs[0])) {
          const [mo, md] = aiMap.get(refs[0])!;
          owner = owner ?? clean(mo);
          due = due ?? clean(md);
        }
        const meta = [owner ? `owner: ${owner}` : "", due ? `due: ${due}` : ""].filter(Boolean).join(" · ");
        sectionLines.push(`- [ ] ${text}${meta ? ` — ${meta}` : ""}${reftag}`);
      } else {
        sectionLines.push(`- ${text}${reftag}`);
      }
      nLines++;
    }
    if (sectionLines.length) {
      out.push(`## ${heading}`, ...sectionLines, "");
    }
  }
  return [out.join("\n").replace(/\s+$/, "") + "\n", nLines, nRefs];
}

/** LLM 不可用/解析失败时，按 type 确定性分组（每条挂自身 atom_id）。 */
function fallbackData(atoms: AtomRow[], aiMap: AiMap): Record<string, unknown> {
  const data: Record<string, SectionItem[]> = {};
  for (const [key] of SECTIONS) data[key] = [];
  for (const a of atoms) {
    const section = TYPE_TO_SECTION[a.type] ?? "tldr";
    const item: SectionItem = { text: a.content, refs: [a.atom_id] };
    if (a.type === "action_item" && aiMap.has(a.atom_id)) {
      [item.owner, item.due] = aiMap.get(a.atom_id)!;
    }
    data[section].push(item);
  }
  return data;
}

// --------------------------------------------------------------------------
// 编排
// --------------------------------------------------------------------------

export async function summarizeDocument(
  con: DB,
  paths: MemoryPaths,
  cfg: Config,
  llm: LLMLike | null,
  docKey: string,
  opts: { style?: string | null; logger?: (line: string) => void } = {},
): Promise<SummaryResult> {
  const doc = store.findDocument(con, docKey);
  if (doc == null) throw new SummarizeError(`未找到文档：${docKey}（先 \`docmem ingest\`，或检查 doc_id/路径）`);
  const docId = doc.doc_id;
  const atoms = store.listAtoms(con, { docId, limit: 100000 });
  if (atoms.length === 0) throw new SummarizeError(`文档 ${docId} 没有原子可摘要（可能 ingest 时用了 --no-llm）`);
  const chunks = store.listChunks(con, docId);

  const aiRows = con.prepare("SELECT atom_id, owner, due FROM action_items WHERE doc_id=?").all(docId) as Array<{
    atom_id: string;
    owner: string | null;
    due: string | null;
  }>;
  const aiMap: AiMap = new Map(aiRows.map((r) => [r.atom_id, [r.owner, r.due]]));
  const validIds = new Set<string>([
    ...atoms.map((a) => a.atom_id),
    ...atoms.map((a) => a.source_ref),
    ...chunks.map((c) => c.chunk_id),
  ]);

  let usedFallback = true;
  let data: Record<string, unknown> = {};
  if (llm != null) {
    const prompt = buildPrompt(doc.title || docId, atomsMenu(atoms, aiMap), opts.style ?? null);
    try {
      const raw = await llm.complete(prompt, { system: SYSTEM, maxTokens: 2400, temperature: 0.2 });
      const parsed = parseJsonObject(raw);
      if (SECTIONS.some(([k]) => Array.isArray(parsed[k]) && (parsed[k] as unknown[]).length > 0)) {
        data = parsed;
        usedFallback = false;
      }
    } catch (e) {
      opts.logger?.(`摘要 LLM 调用失败，改用确定性回退：${e instanceof Error ? `${e.name}: ${e.message}` : e}`);
    }
  }
  if (usedFallback) data = fallbackData(atoms, aiMap);

  const [md, nLines, nRefs] = renderMarkdown(doc, data, atoms, validIds, aiMap);
  const canvas = buildCanvas(doc.title || docId, docId, chunks, atoms);

  fs.mkdirSync(paths.scenariosDir, { recursive: true });
  fs.mkdirSync(paths.canvasDir, { recursive: true });
  const scen = paths.scenarioFile(docId);
  const canv = paths.canvasFile(`${docId}-${Math.floor(Date.now() / 1000)}`);
  fs.writeFileSync(scen, md, "utf-8");
  fs.writeFileSync(canv, canvas, "utf-8");

  store.setDocumentStatus(con, docId, "summarized");
  return {
    docId,
    title: doc.title || docId,
    scenarioPath: scen,
    canvasPath: canv,
    nLines,
    nRefs,
    usedFallback,
  };
}
