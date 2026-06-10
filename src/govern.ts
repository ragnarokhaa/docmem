/** 写入前治理（架构不变量：去重 + 冲突检测 + 安全扫描）。
 *
 * 轻量化决定：相似度由「向量余弦」改为「词集 Jaccard」；库内近邻检索由
 * 向量 KNN 改为「FTS5 关键词召回 top-k 再算 Jaccard」。阈值见 config
 * governance.dedup_jaccard / conflict_jaccard_low。
 *
 * 对每条候选原子按序裁决：
 *   1) 安全扫描：security.scanText；命中 block → drop（不入库）。
 *   2) 去重：Jaccard ≥ dedup_jaccard 视为重复 → skip（先批内、再库内）。
 *   3) 冲突检测：与库内语义相近原子比对，若否定极性/星期不一致 → 标 conflict（仍入库、打标）。
 *   4) 否则 accept（status=active）。
 */

import { ftsQuery, jaccard, simTokens } from "./analyze.js";
import type { Config } from "./config.js";
import type { CandidateAtom } from "./extract.js";
import { scanText, type SecurityFinding } from "./security.js";
import { searchAtoms, type DB } from "./store.js";

export const ACTION_ACCEPT = "accept";
export const ACTION_DUP = "dup";
export const ACTION_DROP = "drop";
export const ACTION_CONFLICT = "conflict";

const NEG_ZH = ["不", "没", "无", "非", "未", "勿", "别", "禁止", "拒绝", "取消", "并未", "尚未"];
const NEG_EN = [
  " not ", " no ", " never ", " cannot ", " can't ", " won't ",
  " isn't ", " aren't ", " don't ", " doesn't ", " didn't ", " without ",
];

export interface Decision {
  candidate: CandidateAtom;
  action: string; // accept | dup | drop | conflict
  reason: string;
  related: string | null; // 关联到的重复/冲突原子标识
  findings: SecurityFinding[];
}

export class GovernResult {
  decisions: Decision[] = [];

  get accepted(): Decision[] {
    return this.decisions.filter((d) => d.action === ACTION_ACCEPT || d.action === ACTION_CONFLICT);
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = { accept: 0, dup: 0, drop: 0, conflict: 0 };
    for (const d of this.decisions) out[d.action] = (out[d.action] ?? 0) + 1;
    return out;
  }
}

function negCount(text: string): number {
  const t = (text ?? "").toLowerCase();
  const padded = ` ${t} `;
  let n = 0;
  for (const m of NEG_EN) n += padded.split(m).length - 1;
  for (const m of NEG_ZH) n += t.split(m).length - 1;
  return n;
}

// 星期别名 → 0~6（中英），用于「同主题但星期取值不同」的矛盾信号
const DAYS: string[][] = [
  ["monday", "周一", "星期一", "礼拜一"],
  ["tuesday", "周二", "星期二", "礼拜二"],
  ["wednesday", "周三", "星期三", "礼拜三"],
  ["thursday", "周四", "星期四", "礼拜四"],
  ["friday", "周五", "星期五", "礼拜五"],
  ["saturday", "周六", "星期六", "礼拜六"],
  ["sunday", "周日", "周天", "星期日", "星期天", "礼拜日", "礼拜天"],
];

function weekdaySet(s: string): Set<number> {
  const low = s.toLowerCase();
  const out = new Set<number>();
  DAYS.forEach((aliases, idx) => {
    if (aliases.some((w) => low.includes(w))) out.add(idx);
  });
  return out;
}

/** 轻量矛盾启发式（调用方已用相似度过滤出同主题）：
 * ① 否定极性相反；或 ② 两句都含星期、但星期不同（强信号、低误报）。 */
export function looksContradictory(a: string, b: string): boolean {
  if ((negCount(a) > 0) !== (negCount(b) > 0)) return true;
  const wa = weekdaySet(a);
  const wb = weekdaySet(b);
  return wa.size > 0 && wb.size > 0 && [...wa].every((x) => !wb.has(x));
}

/** 用 FTS5 召回库内相近原子，返回 [(atomId, jaccard, content)]，按相似度降序。 */
function similarInStore(con: DB, content: string, lang: string, k: number): Array<[string, number, string]> {
  let rows;
  try {
    rows = searchAtoms(con, ftsQuery(content, lang), k * 3);
  } catch {
    return [];
  }
  const ct = simTokens(content, lang);
  const scored: Array<[string, number, string]> = rows.map((r) => [r.atom_id, jaccard(ct, simTokens(r.content, lang)), r.content]);
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, k);
}

/** 对候选原子做治理裁决（不直接写库；写入由 ingest 据 accepted 决策执行）。 */
export function govern(con: DB, candidates: CandidateAtom[], cfg: Config): GovernResult {
  const gov = cfg.governance;
  const lang = cfg.ingest.bm25Language;
  const result = new GovernResult();
  const accepted: Array<[Set<string>, string]> = []; // 批内已接受词集（用于批内去重）

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const toks = simTokens(cand.content, lang);

    // 1) 安全扫描
    if (gov.securityScan) {
      const rep = scanText(cand.content);
      if (rep.blocked) {
        result.decisions.push({
          candidate: cand,
          action: ACTION_DROP,
          reason: "安全扫描拦截：" + [...rep.categories()].sort().join(","),
          related: null,
          findings: rep.findings,
        });
        continue;
      }
    }

    // 2) 去重（先批内，再库内）
    let dupOf: string | null = null;
    for (const [pt, pid] of accepted) {
      if (jaccard(pt, toks) >= gov.dedupJaccard) {
        dupOf = pid;
        break;
      }
    }
    if (dupOf == null) {
      for (const [atomId, sim] of similarInStore(con, cand.content, lang, 3)) {
        if (sim >= gov.dedupJaccard) {
          dupOf = atomId;
          break;
        }
      }
    }
    if (dupOf != null) {
      result.decisions.push({
        candidate: cand,
        action: ACTION_DUP,
        reason: `与 ${dupOf} Jaccard ≥ ${gov.dedupJaccard}`,
        related: dupOf,
        findings: [],
      });
      continue;
    }

    // 3) 冲突检测（库内相近 + 否定极性/星期）
    let conflictWith: string | null = null;
    if (gov.conflictDetection) {
      for (const [atomId, sim, content] of similarInStore(con, cand.content, lang, 5)) {
        if (sim >= gov.conflictJaccardLow && looksContradictory(cand.content, content)) {
          conflictWith = atomId;
          break;
        }
      }
    }

    const action = conflictWith ? ACTION_CONFLICT : ACTION_ACCEPT;
    const reason = conflictWith ? `与 ${conflictWith} 疑似矛盾` : "新原子";
    result.decisions.push({ candidate: cand, action, reason, related: conflictWith, findings: [] });
    accepted.push([toks, `本批#${i}`]);
  }

  return result;
}
