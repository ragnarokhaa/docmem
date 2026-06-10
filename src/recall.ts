/** 召回 + 问答。
 *
 * 轻量化决定：召回只走 FTS5 关键词（BM25 排序）——免费、毫秒级；
 * 去掉向量/RRF 混合通道（Python 版的 hybrid/auto 策略）。
 *
 * 冲突标注（验收「跨文档矛盾能被标注」）：
 *   - 命中里 status='conflict' 的原子（ingest 治理时已打标）直接标注；
 *   - 再对命中集做跨文档两两检测（词集 Jaccard 相近 + 否定极性/星期不一致）。
 *
 * answer()：把命中原子 + L3 冻结快照喂给 LLM 作答，要求每句标 [ref:atom_id]。
 */

import { ftsQuery, jaccard, simTokens } from "./analyze.js";
import type { Config } from "./config.js";
import { looksContradictory } from "./govern.js";
import type { LLMLike } from "./llm.js";
import * as store from "./store.js";
import type { AtomRow, DB } from "./store.js";

export interface RecallHit {
  atom: AtomRow;
  score: number;
  source: "keyword";
  conflict: boolean;
}

export interface RecallResult {
  query: string;
  strategyUsed: "keyword";
  hits: RecallHit[];
  conflicts: Array<[string, string, string]>; // (a, b, note)
}

export interface AskResult {
  query: string;
  answer: string;
  recall: RecallResult;
}

/** 命中集内跨文档两两矛盾检测（词集相近 + 否定极性/星期不一致）。 */
function detectConflicts(atoms: AtomRow[], lang: string, conflictLow: number): Array<[string, string, string]> {
  const out: Array<[string, string, string]> = [];
  if (atoms.length < 2) return out;
  const tokens = atoms.map((a) => simTokens(a.content, lang));
  for (let i = 0; i < atoms.length; i++) {
    for (let j = i + 1; j < atoms.length; j++) {
      if (atoms[i].doc_id === atoms[j].doc_id) continue;
      const sim = jaccard(tokens[i], tokens[j]);
      if (sim >= conflictLow && looksContradictory(atoms[i].content, atoms[j].content)) {
        out.push([atoms[i].atom_id, atoms[j].atom_id, `Jaccard ${sim.toFixed(2)}、疑似矛盾`]);
      }
    }
  }
  return out;
}

export function recall(con: DB, cfg: Config, query: string, opts: { k?: number } = {}): RecallResult {
  const k = opts.k ?? cfg.recall.maxResults;
  const lang = cfg.ingest.bm25Language;

  const rows = store.searchAtoms(con, ftsQuery(query, lang), Math.max(k * 3, 15));
  const hits: RecallHit[] = rows.slice(0, k).map((r, i) => ({
    atom: r,
    score: 1 / (i + 1),
    source: "keyword",
    conflict: (r.status ?? "") === "conflict",
  }));

  const conflicts = detectConflicts(hits.map((h) => h.atom), lang, cfg.governance.conflictJaccardLow);
  const flagged = new Set(conflicts.flatMap(([a, b]) => [a, b]));
  for (const h of hits) {
    if (flagged.has(h.atom.atom_id)) h.conflict = true;
  }
  return { query, strategyUsed: "keyword", hits, conflicts };
}

const ASK_SYSTEM =
  "你是基于检索结果作答的助手。只依据提供的「记忆片段」回答、不杜撰；相关句子后用 " +
  "[ref:atom_id] 标注依据；片段不足以回答时明说『记忆中未找到』；若片段间存在矛盾，指出并说明。";

function askPrompt(query: string, context: string): string {
  return `问题：${query}

记忆片段（每条前为其 atom_id，可作 ref）：
<<<
${context}
>>>

请仅依据上述片段作答，并在相关句子后标注 [ref:atom_id]。`;
}

export async function answer(
  con: DB,
  cfg: Config,
  llm: LLMLike,
  query: string,
  opts: { l3Text?: string; k?: number } = {},
): Promise<AskResult> {
  const rec = recall(con, cfg, query, { k: opts.k });
  const context =
    rec.hits.map((h) => `[${h.atom.atom_id}] (${h.atom.type}) ${h.atom.content}`).join("\n") || "（无相关片段）";
  let system = ASK_SYSTEM;
  const l3 = (opts.l3Text ?? "").trim();
  if (l3) system += "\n\n# 冻结记忆（会话级背景，始终在场）\n" + l3;
  const out = await llm.complete(askPrompt(query, context), { system, maxTokens: 1000, temperature: 0.2 });
  return { query, answer: out, recall: rec };
}
