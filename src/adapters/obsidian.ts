/** Obsidian Vault 适配器（输入 + 输出）。
 *
 * 输入：把 Vault 当 ingest 源。frontmatter 已在 parse 阶段剥离；目录排除 .obsidian /
 *       .trash / 输出子目录 / 用户自定义。可选 watch：文件变更防抖后自动 ingest。
 * 输出：把 L2 摘要 + Mermaid 画布以带 frontmatter 的笔记幂等写回 Vault 输出子目录；
 *       [ref:id] → [[chunk]] wikilink，并镜像被引用的 L0 chunk 使链接可解析（带反链/图谱）。
 *
 * 单一 owner 约定：写回的笔记都带 `docmem_generated: true`，只覆盖 docmem 自己生成的
 * 文件，绝不触碰用户笔记。
 */

import * as fs from "node:fs";
import * as path from "node:path";

import YAML from "yaml";

import type { Engine } from "../engine.js";
import { DocmemError } from "../errors.js";
import type { IngestReport } from "../ingest.js";
import { isSupported } from "../parse.js";
import * as store from "../store.js";
import type { ChunkRow } from "../store.js";
import { buildCanvas } from "../summarize.js";

const DEFAULT_DIR_EXCLUDES = [".obsidian", ".trash", ".git", "node_modules"];

export interface ObsidianOptions {
  vaultPath?: string;
  noLlm?: boolean;
  logger?: (line: string) => void;
}

function resolveVault(engine: Engine, vaultPath?: string): string {
  const v = (vaultPath ?? engine.cfg.obsidian.vaultPath ?? "").trim();
  if (!v) throw new DocmemError("未配置 Obsidian vault_path（在 config.yaml 设 obsidian.vault_path 或显式传入）");
  if (!fs.existsSync(v) || !fs.statSync(v).isDirectory()) throw new DocmemError(`Vault 不存在或不是目录：${v}`);
  return path.resolve(v);
}

/** 递归收集 Vault 内受支持的文本文件，应用目录排除（隐藏目录一律跳过）。 */
export function collectVaultFiles(vaultPath: string, excludeDirs: string[] = []): string[] {
  const exSet = new Set([...DEFAULT_DIR_EXCLUDES, ...excludeDirs.filter(Boolean)]);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      if (exSet.has(name)) continue;
      const f = path.join(dir, name);
      const st = fs.statSync(f);
      if (st.isDirectory()) walk(f);
      else if (st.isFile() && isSupported(f)) out.push(f);
    }
  };
  walk(vaultPath);
  return out;
}

/** 导入：扫描 Vault → engine.ingest。自动排除输出子目录，避免回写产物被再次导入。 */
export async function importVault(
  engine: Engine,
  opts: ObsidianOptions = {},
): Promise<{ vaultPath: string; files: string[]; report: IngestReport }> {
  const vaultPath = resolveVault(engine, opts.vaultPath);
  const excludes = [...engine.cfg.obsidian.exclude, engine.cfg.obsidian.outputFolder];
  const files = collectVaultFiles(vaultPath, excludes);
  const noLlm = opts.noLlm ?? !engine.hasCredential();
  const report = await engine.ingest(files, { noLlm, logger: opts.logger });
  return { vaultPath, files, report };
}

// --------------------------------------------------------------------------
// 输出
// --------------------------------------------------------------------------
const REF_RE = /\[ref:([^\]]+)\]/g;

/** chunk_id（doc#c0000）→ Obsidian wikilink 友好的笔记名（doc__c0000）。 */
function chunkNoteName(chunkId: string): string {
  return chunkId.replace(/#/g, "__");
}

function frontmatterBlock(data: Record<string, unknown>): string {
  return "---\n" + YAML.stringify(data).trimEnd() + "\n---\n";
}

/** 把 [ref:id ...] 替换为 [[chunk]] wikilink，并收集被引用的 chunk。 */
function transformRefs(engine: Engine, md: string): { text: string; chunks: Map<string, ChunkRow> } {
  const chunks = new Map<string, ChunkRow>();
  const text = md.replace(REF_RE, (whole, inner: string) => {
    const links: string[] = [];
    for (const id of inner.split(/\s+/).filter(Boolean)) {
      const ch = engine.drillDown(id);
      if (ch) {
        chunks.set(ch.chunk_id, ch);
        links.push(`[[${chunkNoteName(ch.chunk_id)}]]`);
      }
    }
    return links.length ? `（来源：${links.join(" ")}）` : whole;
  });
  return { text, chunks };
}

export interface ExportResult {
  vaultPath: string;
  outDir: string;
  summaries: string[];
  canvases: string[];
  mirroredChunks: number;
  skipped: string[];
}

/** 导出：把已生成 L2 摘要的文档以带 frontmatter 的笔记幂等写回 Vault。 */
export function exportVault(engine: Engine, opts: ObsidianOptions = {}): ExportResult {
  const vaultPath = resolveVault(engine, opts.vaultPath);
  const cfg = engine.cfg.obsidian;
  const outDir = path.join(vaultPath, cfg.outputFolder);
  const summariesDir = path.join(outDir, "summaries");
  const canvasDir = path.join(outDir, "canvas");
  const refsDir = path.join(outDir, "refs");
  fs.mkdirSync(summariesDir, { recursive: true });
  fs.mkdirSync(canvasDir, { recursive: true });

  const wikilink = cfg.linkStyle !== "plain";
  const res: ExportResult = { vaultPath, outDir, summaries: [], canvases: [], mirroredChunks: 0, skipped: [] };
  const now = new Date().toISOString();

  for (const doc of store.listDocuments(engine.db)) {
    const scenarioPath = engine.paths.scenarioFile(doc.doc_id);
    if (!fs.existsSync(scenarioPath)) {
      res.skipped.push(doc.doc_id);
      continue;
    }
    const rawMd = fs.readFileSync(scenarioPath, "utf-8");

    let body = rawMd;
    let refChunks = new Map<string, ChunkRow>();
    if (wikilink) {
      const t = transformRefs(engine, rawMd);
      body = t.text;
      refChunks = t.chunks;
    }

    const fm = frontmatterBlock({
      docmem_generated: true,
      doc_id: doc.doc_id,
      source: doc.path,
      generated_at: now,
      tags: ["docmem", "summary"],
    });
    const summaryFile = path.join(summariesDir, `${doc.doc_id}.md`);
    fs.writeFileSync(summaryFile, fm + "\n" + body, "utf-8");
    res.summaries.push(summaryFile);

    // 画布：从 store 重建 Mermaid，作为 ```mermaid 笔记（Obsidian 原生渲染）
    const chunks = store.listChunks(engine.db, doc.doc_id);
    const atoms = store.listAtoms(engine.db, { docId: doc.doc_id, limit: 100000 });
    const mermaid = buildCanvas(doc.title || doc.doc_id, doc.doc_id, chunks, atoms).trimEnd();
    const canvasFm = frontmatterBlock({ docmem_generated: true, doc_id: doc.doc_id, tags: ["docmem", "canvas"] });
    const canvasFile = path.join(canvasDir, `${doc.doc_id}.md`);
    fs.writeFileSync(
      canvasFile,
      canvasFm + `\n# ${doc.title || doc.doc_id} — 画布\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
      "utf-8",
    );
    res.canvases.push(canvasFile);

    // 镜像被引用的 L0 chunk，使 [[wikilink]] 可解析（产生反链 / 关系图）
    if (wikilink && cfg.mirrorRefs && refChunks.size) {
      const docRefsDir = path.join(refsDir, doc.doc_id);
      fs.mkdirSync(docRefsDir, { recursive: true });
      for (const ch of refChunks.values()) {
        const noteFm = frontmatterBlock({
          docmem_generated: true,
          doc_id: doc.doc_id,
          chunk_id: ch.chunk_id,
          tags: ["docmem", "chunk"],
        });
        const noteFile = path.join(docRefsDir, `${chunkNoteName(ch.chunk_id)}.md`);
        fs.writeFileSync(noteFile, noteFm + "\n" + (ch.text ?? "") + "\n", "utf-8");
        res.mirroredChunks++;
      }
    }
  }
  return res;
}

// --------------------------------------------------------------------------
// 监听（前台 TUI 进程内的后台 worker）
// --------------------------------------------------------------------------
export interface WatchEvent {
  type: "ingested" | "error";
  files?: string[];
  report?: IngestReport;
  error?: string;
}

/** 监听 Vault 变更，防抖后自动 ingest 变更文件。返回 close 句柄。 */
export function watchVault(
  engine: Engine,
  opts: ObsidianOptions & { debounceMs?: number } = {},
  onEvent?: (e: WatchEvent) => void,
): { close: () => void } {
  const vaultPath = resolveVault(engine, opts.vaultPath);
  const excludes = new Set(
    [...DEFAULT_DIR_EXCLUDES, ...engine.cfg.obsidian.exclude, engine.cfg.obsidian.outputFolder].filter(Boolean),
  );
  const debounceMs = opts.debounceMs ?? 1500;
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const excluded = (rel: string) => rel.split(path.sep).some((seg) => seg.startsWith(".") || excludes.has(seg));

  const watcher = fs.watch(vaultPath, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const rel = filename.toString();
    if (excluded(rel)) return;
    const abs = path.join(vaultPath, rel);
    if (!isSupported(abs)) return;
    pending.add(abs);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const files = [...pending].filter((p) => fs.existsSync(p));
      pending.clear();
      timer = null;
      if (!files.length) return;
      engine
        .ingest(files, { noLlm: opts.noLlm ?? !engine.hasCredential() })
        .then((report) => onEvent?.({ type: "ingested", files, report }))
        .catch((e) => onEvent?.({ type: "error", error: e instanceof Error ? e.message : String(e) }));
    }, debounceMs);
  });

  return {
    close: () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}
