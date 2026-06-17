/** 飞书双向同步编排（系统级双向，单篇单一 owner）。
 *
 * 导入：飞书 docx 纯文本 → 落地 <home>/feishu/<id>.md → engine.ingest（复用切分/治理/幂等）。
 * 导出：把 docmem 生成的 L2 摘要写回飞书新建文档；已映射则清空后覆盖。导出跳过「从飞书导入」
 *       的文档，避免把飞书原文又写回飞书（单一 owner）。
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type { FeishuConfig } from "../../config.js";
import type { Engine } from "../../engine.js";
import { DocmemError } from "../../errors.js";
import type { IngestReport } from "../../ingest.js";
import * as store from "../../store.js";
import { markdownToBlocks } from "./blockmap.js";
import { HttpFeishuClient, type FeishuClient } from "./client.js";

export * from "./client.js";
export { markdownToBlocks } from "./blockmap.js";
export type { FeishuBlock } from "./blockmap.js";

const SOURCE = "feishu";

export interface FeishuProbe {
  credsPresent: boolean;
  reachable: boolean;
  detail: string;
}

/** 连通性体检：检查环境变量凭证 + 尝试取一次 token。绝不抛。 */
export async function probeFeishu(cfg: FeishuConfig): Promise<FeishuProbe> {
  const appId = process.env[cfg.appIdEnv];
  const appSecret = process.env[cfg.appSecretEnv];
  if (!appId || !appSecret) {
    return { credsPresent: false, reachable: false, detail: `未设置环境变量 ${cfg.appIdEnv} / ${cfg.appSecretEnv}` };
  }
  try {
    const client = new HttpFeishuClient({ appId, appSecret, baseUrl: cfg.baseUrl }, { retries: 1 });
    await client.ping();
    return { credsPresent: true, reachable: true, detail: "tenant_access_token 获取成功" };
  } catch (e) {
    return { credsPresent: true, reachable: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

function sha(s: string): string {
  return createHash("sha256").update(s, "utf-8").digest("hex");
}

function cacheDir(engine: Engine): string {
  return path.join(engine.paths.home, "feishu");
}

export interface FeishuImportResult {
  files: string[];
  report: IngestReport;
}

/** 导入配置（或显式传入）的飞书文档为本地记忆。 */
export async function importFeishu(
  engine: Engine,
  client: FeishuClient,
  opts: { documentIds?: string[]; noLlm?: boolean; logger?: (line: string) => void } = {},
): Promise<FeishuImportResult> {
  store.ensureSyncMap(engine.db);
  const ids = (opts.documentIds ?? engine.cfg.feishu.importDocumentIds).filter(Boolean);
  if (!ids.length) throw new DocmemError("未配置要导入的飞书文档（feishu.import.document_ids 或 --doc）");

  const dir = cacheDir(engine);
  fs.mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  for (const id of ids) {
    const content = await client.getRawContent(id);
    const file = path.join(dir, `${id}.md`);
    fs.writeFileSync(file, content.endsWith("\n") ? content : content + "\n", "utf-8");
    files.push(file);
    store.upsertSyncMap(engine.db, {
      source: SOURCE,
      direction: "import",
      externalId: id,
      contentHash: sha(content),
      status: "fetched",
    });
  }

  const noLlm = opts.noLlm ?? !engine.hasCredential();
  const report = await engine.ingest(files, { noLlm, logger: opts.logger });

  // 回填 doc_id（文件名即 document_id）
  for (const d of report.docs) {
    const id = path.basename(d.path, ".md");
    store.upsertSyncMap(engine.db, {
      source: SOURCE,
      direction: "import",
      externalId: id,
      docId: d.docId,
      status: d.status,
    });
  }
  return { files, report };
}

export interface FeishuExportResult {
  exported: Array<{ docId: string; documentId: string; created: boolean }>;
  skipped: string[];
}

/** 把 docmem 的 L2 摘要导出/回写为飞书文档（单一 owner：跳过飞书导入来的文档）。 */
export async function exportFeishu(
  engine: Engine,
  client: FeishuClient,
  opts: { folderToken?: string } = {},
): Promise<FeishuExportResult> {
  store.ensureSyncMap(engine.db);
  const folderToken = opts.folderToken ?? engine.cfg.feishu.exportFolderToken;
  const importedDocIds = new Set(
    store.listSyncMap(engine.db, SOURCE).filter((r) => r.direction === "import" && r.doc_id).map((r) => r.doc_id),
  );

  const res: FeishuExportResult = { exported: [], skipped: [] };
  for (const doc of store.listDocuments(engine.db)) {
    const scenarioPath = engine.paths.scenarioFile(doc.doc_id);
    if (!fs.existsSync(scenarioPath)) {
      res.skipped.push(doc.doc_id);
      continue;
    }
    if (importedDocIds.has(doc.doc_id)) {
      res.skipped.push(doc.doc_id); // 飞书原文：只读入，不回写
      continue;
    }

    const md = fs.readFileSync(scenarioPath, "utf-8");
    const blocks = markdownToBlocks(md);
    const existing = store.getSyncMapByDoc(engine.db, SOURCE, "export", doc.doc_id);
    let documentId: string;
    let created = false;
    if (existing && existing.external_id) {
      documentId = existing.external_id;
      await client.clearDocument(documentId);
    } else {
      documentId = await client.createDocument(doc.title || doc.doc_id, folderToken);
      created = true;
    }
    await client.appendBlocks(documentId, blocks);
    store.upsertSyncMap(engine.db, {
      source: SOURCE,
      direction: "export",
      externalId: documentId,
      docId: doc.doc_id,
      contentHash: sha(md),
      status: "ok",
    });
    res.exported.push({ docId: doc.doc_id, documentId, created });
  }
  return res;
}
