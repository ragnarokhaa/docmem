/** LLM 抽取 L1 原子。
 *
 * 逐 chunk 调云端 LLM，要求输出 JSON 数组；每条原子
 * {type, content, salience, owner?, due?}。鲁棒解析靠 jsonutil 宽进。
 *
 * 原子的 source_ref 直接取该 chunk 的 chunk_id —— 下钻锚点天然正确、
 * 无需模型自报，保住 L1→L0 不变量。LLM 经参数注入，测试可用假客户端。
 */

import { parseJsonArray } from "./jsonutil.js";
import type { LLMLike } from "./llm.js";

export const ATOM_TYPES = [
  "fact", "decision", "action_item", "risk",
  "question", "entity", "term", "preference",
] as const;

const TYPE_ALIASES: Record<string, string> = {
  action: "action_item", todo: "action_item", task: "action_item",
  definition: "term", glossary: "term", terminology: "term",
  entity_name: "entity", person: "entity", project: "entity",
  pref: "preference", issue: "question", open_question: "question",
  risk_item: "risk",
};

export interface CandidateAtom {
  docId: string;
  chunkId: string;
  type: string;
  content: string;
  salience: number;
  owner: string | null;
  due: string | null;
  sourceRef: string; // = chunkId（下钻锚点）
}

const SYSTEM = "你是严谨的信息抽取器。只输出 JSON，不杜撰、不解释。";

function buildPrompt(chunk: string): string {
  return `从下面的「文档片段」中抽取可复用的原子信息，输出 JSON 数组。每个元素形如：
{"type": <类型>, "content": <一句自洽的事实，与原文同语言>, "salience": <0~1 重要度>, "owner": <负责人或 null>, "due": <截止期或 null>}

类型枚举（只能取其一）：
  fact 事实 | decision 决策 | action_item 行动项 | risk 风险 | question 未决问题 | entity 实体(项目/人/系统) | term 术语/定义 | preference 偏好

要求：
- content 必须自洽、可独立理解、忠于原文，不臆造；同一信息只抽一次。
- 仅当 type 为 action_item 且片段明确给出时，才填 owner/due，否则一律 null。
- 没有可抽取的信息时，输出空数组 []。
- 只输出 JSON 数组本身，不要任何解释或 markdown 围栏。

文档片段：
<<<
${chunk}
>>>`;
}

export interface ExtractOptions {
  maxChunkChars?: number;
  maxTokens?: number;
  logger?: (line: string) => void;
}

/** 对 chunkInputs（[chunkId, text] 序列）逐块抽取候选原子。
 * 单块解析/调用失败不致命（记日志后跳过），保证整篇 ingest 的鲁棒性。 */
export async function extractAtoms(
  docId: string,
  chunkInputs: Array<[string, string]>,
  llm: LLMLike,
  opts: ExtractOptions = {},
): Promise<CandidateAtom[]> {
  const maxChunkChars = opts.maxChunkChars ?? 6000;
  const maxTokens = opts.maxTokens ?? 1500;
  const out: CandidateAtom[] = [];
  for (const [chunkId, text] of chunkInputs) {
    if (!(text ?? "").trim()) continue;
    let raw: string;
    try {
      raw = await llm.complete(buildPrompt(text.slice(0, maxChunkChars)), {
        system: SYSTEM,
        maxTokens,
        temperature: 0,
      });
    } catch (e) {
      opts.logger?.(`抽取调用失败 ${chunkId}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`);
      continue;
    }
    for (const item of parseJsonArray(raw)) {
      const cand = toCandidate(docId, chunkId, item);
      if (cand != null) out.push(cand);
    }
  }
  return out;
}

function cleanOpt(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || ["null", "none", "n/a", "na", "无", "待定"].includes(s.toLowerCase())) return null;
  return s.slice(0, 120);
}

function toCandidate(docId: string, chunkId: string, item: unknown): CandidateAtom | null {
  if (item == null || typeof item !== "object" || Array.isArray(item)) return null;
  const d = item as Record<string, unknown>;
  const content = String(d.content ?? d.text ?? "").trim();
  if (!content) return null;
  let t = String(d.type ?? "fact").trim().toLowerCase();
  t = TYPE_ALIASES[t] ?? t;
  if (!(ATOM_TYPES as readonly string[]).includes(t)) t = "fact";
  let sal = Number(d.salience ?? 0.5);
  if (Number.isNaN(sal)) sal = 0.5;
  sal = Math.min(Math.max(sal, 0), 1);
  return {
    docId,
    chunkId,
    type: t,
    content: content.slice(0, 2000),
    salience: sal,
    owner: t === "action_item" ? cleanOpt(d.owner) : null,
    due: t === "action_item" ? cleanOpt(d.due) : null,
    sourceRef: chunkId,
  };
}
