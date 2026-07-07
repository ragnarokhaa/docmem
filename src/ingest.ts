/** Ingest 管线编排：parse → chunk → 写 L0 → 抽 L1 → 治理 → 写 L1。
 *
 * 幂等：按文件内容 hash 跳过未变更文档；内容变更则级联删除旧版后重导。
 * 不变量：每条 atom 的 source_ref 指向其来源 chunk_id，经 store.drillDown
 * 可取回 L0 原文。
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { ftsTokenize } from "./analyze.js";
import { chunkDocument, type Chunk } from "./chunk.js";
import type { Config } from "./config.js";
import { IngestError, ParseError } from "./errors.js";
import { extractAtoms, type CandidateAtom } from "./extract.js";
import * as governmod from "./govern.js";
import type { LLMLike } from "./llm.js";
import { isSupported, parseFile } from "./parse.js";
import type { MemoryPaths } from "./paths.js";
import * as store from "./store.js";

function slug(s: string): string {
  const t = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return t.slice(0, 40) || "doc";
}

/** 稳定 doc_id = slug(文件名) + 绝对路径 hash 前 8 位（同一文件位置稳定不变）。 */
export function makeDocId(p: string): string {
  const abs = path.resolve(p);
  const h = createHash("sha256").update(abs, "utf-8").digest("hex").slice(0, 8);
  return `${slug(path.basename(abs, path.extname(abs)))}-${h}`;
}

export function fileHash(p: string): string {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

export interface DocIngestReport {
  path: string;
  docId: string;
  status: "ingested" | "reingested" | "skipped" | "error";
  title: string;
  nChunks: number;
  nCandidates: number;
  nAtoms: number;
  byType: Record<string, number>;
  deduped: number;
  dropped: number;
  conflicts: number;
  error: string;
}

export interface IngestReport {
  docs: DocIngestReport[];
}

export function reportCounts(r: IngestReport) {
  return {
    nIngested: r.docs.filter((d) => d.status === "ingested" || d.status === "reingested").length,
    nSkipped: r.docs.filter((d) => d.status === "skipped").length,
    nError: r.docs.filter((d) => d.status === "error").length,
    totalAtoms: r.docs.reduce((s, d) => s + d.nAtoms, 0),
    totalChunks: r.docs.reduce((s, d) => s + d.nChunks, 0),
  };
}

/** 把输入（文件/文件夹）展开为去重后的受支持文件列表（跳过隐藏项）。 */
export function collectFiles(inputs: string[]): string[] {
  const found: string[] = [];
  for (const raw of inputs) {
    const p = path.resolve(raw);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      const walk = (dir: string) => {
        for (const name of fs.readdirSync(dir).sort()) {
          if (name.startsWith(".")) continue;
          const f = path.join(dir, name);
          const st = fs.statSync(f);
          if (st.isDirectory()) walk(f);
          else if (st.isFile() && isSupported(f)) found.push(f);
        }
      };
      walk(p);
    } else if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      found.push(p);
    } else {
      throw new IngestError(`路径不存在：${p}`);
    }
  }
  const seen = new Set<string>();
  return found.filter((f) => {
    const rp = path.resolve(f);
    if (seen.has(rp)) return false;
    seen.add(rp);
    return true;
  });
}

function refMd(docId: string, chunkId: string, c: Chunk, src: string): string {
  return (
    "<!-- docmem-chunk\n" +
    `doc_id: ${docId}\nchunk_id: ${chunkId}\nord: ${c.ord}\n` +
    `heading: ${c.heading}\nsource: ${src}\ntoken_len: ${c.tokenLen}\n-->\n\n` +
    c.text +
    "\n"
  );
}

/** 解析→切分→写 L0→抽 L1→治理→写 L1。整篇在一个事务内，失败回滚。 */
export async function ingestFile(
  con: store.DB,
  paths: MemoryPaths,
  cfg: Config,
  llm: LLMLike | null,
  filePath: string,
  opts: { logger?: (line: string) => void } = {},
): Promise<DocIngestReport> {
  const docId = makeDocId(filePath);
  const rep: DocIngestReport = {
    path: filePath, docId, status: "ingested", title: "",
    nChunks: 0, nCandidates: 0, nAtoms: 0, byType: {}, deduped: 0, dropped: 0, conflicts: 0, error: "",
  };
  const docDir = paths.refsDocDir(docId);
  const stageDir = docDir + ".staging";
  con.exec("BEGIN");
  try {
    const h = fileHash(filePath);
    const existing = store.getDocument(con, docId);
    if (existing != null && existing.hash === h) {
      rep.status = "skipped";
      rep.title = existing.title ?? "";
      rep.nAtoms = store.countAtoms(con, { docId });
      rep.nChunks = store.countChunks(con, docId);
      con.exec("ROLLBACK");
      return rep;
    }
    if (existing != null) {
      store.deleteDocumentCascade(con, docId);
      rep.status = "reingested";
    }

    const parsed = parseFile(filePath);
    rep.title = parsed.title;
    const chunks = chunkDocument(parsed.text, cfg.ingest.chunk);
    if (chunks.length === 0) throw new IngestError("切分得到 0 个 chunk");
    rep.nChunks = chunks.length;
    const lang = cfg.ingest.bm25Language;

    // ---- 写 L0：documents + refs/ + chunks(+fts) ----
    // 新 refs 先写入暂存目录，提交前才替换旧目录：
    // 中途任何失败（解析/抽取/入库）ROLLBACK 后，旧 refs（源副本 + chunk 文件）原样保留。
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      fs.copyFileSync(filePath, path.join(stageDir, "source" + parsed.ext));
    } catch {
      /* 源文件副本失败不致命 */
    }

    store.insertDocument(con, {
      docId,
      path: path.resolve(filePath),
      title: parsed.title,
      hash: h,
      mtime: Math.floor(fs.statSync(filePath).mtimeMs / 1000),
      status: "ingested",
    });
    const chunkInputs: Array<[string, string]> = [];
    for (const c of chunks) {
      const chunkId = `${docId}#c${String(c.ord).padStart(4, "0")}`;
      const refFile = path.join(docDir, `chunk-${String(c.ord).padStart(4, "0")}.md`);
      fs.writeFileSync(path.join(stageDir, path.basename(refFile)), refMd(docId, chunkId, c, path.resolve(filePath)), "utf-8");
      store.insertChunk(con, {
        chunkId, docId, ord: c.ord, text: c.text, refPath: refFile,
        tokenLen: c.tokenLen, ftsText: ftsTokenize(c.text, lang),
      });
      chunkInputs.push([chunkId, c.text]);
    }

    // ---- 抽 L1（LLM）----
    let candidates: CandidateAtom[] = [];
    if (llm != null) {
      candidates = await extractAtoms(docId, chunkInputs, llm, { logger: opts.logger });
    }
    rep.nCandidates = candidates.length;

    // ---- 治理 + 写 L1 ----
    const result = governmod.govern(con, candidates, cfg);
    let idx = 0;
    for (const d of result.decisions) {
      if (d.action === governmod.ACTION_ACCEPT || d.action === governmod.ACTION_CONFLICT) {
        const cand = d.candidate;
        const atomId = `${docId}#a${String(idx).padStart(4, "0")}`;
        idx++;
        store.insertAtom(con, {
          atomId,
          docId,
          chunkId: cand.chunkId,
          type: cand.type,
          content: cand.content,
          salience: cand.salience,
          sourceRef: cand.sourceRef || cand.chunkId,
          status: d.action === governmod.ACTION_CONFLICT ? "conflict" : "active",
          ftsText: ftsTokenize(cand.content, lang),
        });
        if (cand.type === "action_item") {
          store.insertActionItem(con, { atomId, owner: cand.owner, due: cand.due, status: "open", docId });
        }
        rep.nAtoms++;
        rep.byType[cand.type] = (rep.byType[cand.type] ?? 0) + 1;
        if (d.action === governmod.ACTION_CONFLICT) rep.conflicts++;
      } else if (d.action === governmod.ACTION_DUP) {
        rep.deduped++;
      } else if (d.action === governmod.ACTION_DROP) {
        rep.dropped++;
      }
    }

    fs.rmSync(docDir, { recursive: true, force: true });
    fs.renameSync(stageDir, docDir);
    con.exec("COMMIT");
    return rep;
  } catch (e) {
    con.exec("ROLLBACK");
    fs.rmSync(stageDir, { recursive: true, force: true });
    rep.status = "error";
    rep.error =
      e instanceof ParseError || e instanceof IngestError
        ? e.message
        : e instanceof Error
          ? `${e.name}: ${e.message}`
          : String(e);
    return rep;
  }
}

/** 对一组输入路径逐文件 ingest，汇总为 IngestReport。 */
export async function ingestPaths(
  con: store.DB,
  paths: MemoryPaths,
  cfg: Config,
  llm: LLMLike | null,
  inputs: string[],
  opts: { logger?: (line: string) => void } = {},
): Promise<IngestReport> {
  const report: IngestReport = { docs: [] };
  for (const f of collectFiles(inputs)) {
    report.docs.push(await ingestFile(con, paths, cfg, llm, f, opts));
  }
  return report;
}
