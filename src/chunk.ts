/** 结构感知切分。
 *
 * 优先按 markdown `#` 标题分节；任一节超过 maxTokens 时，在其内部按
 * 「段落 → 句子 → 硬字符」逐级回退，做带 overlap 的滑窗切分。
 *
 * 不变量：chunk.text 始终是原文的逐字切片，保住 L0 可下钻。
 *   - 未超限的小节整体落为一个 chunk，逐字保留原始空白；
 *   - 仅超长节才会被重组（段落以 \n\n 连接、相邻窗口 overlap 共享段落）。
 */

import { countTokens } from "./analyze.js";
import type { ChunkConfig } from "./config.js";

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const PARA_SPLIT = /\n\s*\n/;
const SENT_SPLIT = /(?<=[。！？!?.;；\n])/;

export interface Chunk {
  ord: number;
  text: string;
  tokenLen: number;
  heading: string;
}

/** 把整篇文本切成有序 chunk 列表。 */
export function chunkDocument(text: string, cfg: ChunkConfig): Chunk[] {
  text = text ?? "";
  if (!text.trim()) return [];

  const sections = cfg.mode === "structure" ? splitByHeadings(text) : [["", text] as const];
  const maxTok = Math.max(Math.trunc(cfg.maxTokens), 64);
  const overlap = Math.max(Math.min(Math.trunc(cfg.overlap), Math.trunc(maxTok / 2)), 0);

  const chunks: Chunk[] = [];
  for (const [heading, rawBody] of sections) {
    const body = rawBody.replace(/^\n+|\n+$/g, "");
    if (!body.trim()) continue;
    if (countTokens(body) <= maxTok) {
      chunks.push({ ord: 0, text: body, tokenLen: countTokens(body), heading });
    } else {
      for (const piece of windowSplit(body, maxTok, overlap)) {
        if (piece.trim()) chunks.push({ ord: 0, text: piece, tokenLen: countTokens(piece), heading });
      }
    }
  }

  if (chunks.length === 0) {
    const body = text.trim();
    chunks.push({ ord: 0, text: body, tokenLen: countTokens(body), heading: "" });
  }
  chunks.forEach((c, i) => (c.ord = i));
  return chunks;
}

/** 按标题行切分；标题行计入本节正文（逐字、可下钻）。 */
function splitByHeadings(text: string): Array<readonly [string, string]> {
  const sections: Array<readonly [string, string]> = [];
  let curHead = "";
  let cur: string[] = [];

  const flush = () => {
    if (cur.length) sections.push([curHead, cur.join("\n")] as const);
  };

  for (const ln of text.split("\n")) {
    const m = HEADING_RE.exec(ln);
    if (m) {
      flush();
      curHead = m[2].trim();
      cur = [ln];
    } else {
      cur.push(ln);
    }
  }
  flush();
  return sections.length ? sections : [["", text] as const];
}

/** 把超长节按 token 滑窗切分（带 overlap）。 */
function windowSplit(body: string, maxTok: number, overlap: number): string[] {
  const units = atomicUnits(body, maxTok);
  if (units.length === 0) return [];
  const windows: string[] = [];
  let cur: string[] = [];
  let curTok = 0;
  for (const u of units) {
    const ut = countTokens(u);
    if (cur.length && curTok + ut > maxTok) {
      windows.push(cur.join("\n\n"));
      [cur, curTok] = carryOverlap(cur, overlap);
    }
    cur.push(u);
    curTok += ut;
  }
  if (cur.length) windows.push(cur.join("\n\n"));
  return windows;
}

/** 从已落窗口尾部回带若干 unit，累计 token 达到 overlap 即止。 */
function carryOverlap(cur: string[], overlap: number): [string[], number] {
  if (overlap <= 0) return [[], 0];
  const back: string[] = [];
  let bt = 0;
  for (let i = cur.length - 1; i >= 0; i--) {
    back.unshift(cur[i]);
    bt += countTokens(cur[i]);
    if (bt >= overlap) break;
  }
  return [back, bt];
}

/** 把正文拆成「每个 ≤ maxTok」的最小单元：段落 → 句子 → 硬字符。 */
function atomicUnits(body: string, maxTok: number): string[] {
  const units: string[] = [];
  for (const para of body.split(PARA_SPLIT)) {
    if (!para.trim()) continue;
    if (countTokens(para) <= maxTok) {
      units.push(para);
      continue;
    }
    let buf = "";
    for (const sent of para.split(SENT_SPLIT)) {
      if (!sent) continue;
      if (countTokens(buf + sent) <= maxTok) {
        buf += sent;
      } else {
        if (buf) units.push(buf);
        if (countTokens(sent) <= maxTok) {
          buf = sent;
        } else {
          units.push(...hardPieces(sent, maxTok));
          buf = "";
        }
      }
    }
    if (buf) units.push(buf);
  }
  return units;
}

/** 最后兜底：按字符窗口硬切（CJK 1 字≈1 token，故 ≤maxTok 字符必不超预算）。
 * 按码点（而非 UTF-16 code unit）切，避免把代理对切成孤立代理项、损坏原文。 */
function hardPieces(s: string, maxTok: number): string[] {
  const size = Math.max(maxTok, 1);
  const cps = [...s];
  const out: string[] = [];
  for (let i = 0; i < cps.length; i += size) out.push(cps.slice(i, i + size).join(""));
  return out;
}
