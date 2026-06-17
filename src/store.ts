/** SQLite 存储层：连接、建 schema、init 幂等、CRUD、FTS5 检索、下钻。
 *
 * 用 Node 内置 node:sqlite（含 FTS5），零原生依赖；召回与治理走 FTS5 + 词集相似度。
 *
 * FTS5 用常规表（非 external-content）：基表保留逐字原文（L0 可下钻），
 * `*_fts` 存「分词后」的可索引形式，两者 rowid 对齐以便 MATCH 命中后 JOIN 回原文。
 */

import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { DEFAULT_CONFIG_YAML } from "./config.js";
import { StoreError } from "./errors.js";
import type { MemoryPaths } from "./paths.js";

export const SCHEMA_VERSION = 3;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta(
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- L0 原文层
CREATE TABLE IF NOT EXISTS documents(
  doc_id      TEXT PRIMARY KEY,
  path        TEXT,
  title       TEXT,
  hash        TEXT,
  mtime       INTEGER,
  ingested_at INTEGER,
  status      TEXT
);
CREATE INDEX IF NOT EXISTS idx_documents_hash   ON documents(hash);
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);

CREATE TABLE IF NOT EXISTS chunks(
  chunk_id  TEXT PRIMARY KEY,
  doc_id    TEXT,
  ord       INTEGER,
  text      TEXT,
  ref_path  TEXT,
  token_len INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, ord);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text);

-- L1 原子层
CREATE TABLE IF NOT EXISTS atoms(
  atom_id    TEXT PRIMARY KEY,
  doc_id     TEXT,
  chunk_id   TEXT,
  type       TEXT,
  content    TEXT,
  salience   REAL,
  source_ref TEXT,
  status     TEXT DEFAULT 'active',
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_atoms_doc    ON atoms(doc_id);
CREATE INDEX IF NOT EXISTS idx_atoms_chunk  ON atoms(chunk_id);
CREATE INDEX IF NOT EXISTS idx_atoms_type   ON atoms(type);
CREATE INDEX IF NOT EXISTS idx_atoms_status ON atoms(status);
CREATE VIRTUAL TABLE IF NOT EXISTS atoms_fts USING fts5(content);

CREATE TABLE IF NOT EXISTS action_items(
  atom_id TEXT PRIMARY KEY,
  owner   TEXT,
  due     TEXT,
  status  TEXT,
  doc_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_action_items_status ON action_items(status);

-- 会话全文检索
CREATE TABLE IF NOT EXISTS sessions(
  session_id TEXT PRIMARY KEY,
  started_at INTEGER,
  kind       TEXT
);
CREATE TABLE IF NOT EXISTS messages(
  msg_id     TEXT PRIMARY KEY,
  session_id TEXT,
  role       TEXT,
  content    TEXT,
  ts         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);

-- L3 审计
CREATE TABLE IF NOT EXISTS profile_versions(
  ver      INTEGER PRIMARY KEY AUTOINCREMENT,
  target   TEXT,
  snapshot TEXT,
  reason   TEXT,
  ts       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_profile_versions_target ON profile_versions(target, ver);

-- 外部同步映射（飞书 / Obsidian 等）：external_id ↔ doc_id，含内容 hash 做增量
CREATE TABLE IF NOT EXISTS sync_map(
  source         TEXT NOT NULL,        -- 'feishu' | 'obsidian'
  direction      TEXT NOT NULL,        -- 'import' | 'export'
  external_id    TEXT NOT NULL,        -- 飞书 document_id / 其他外部标识
  doc_id         TEXT,
  content_hash   TEXT,
  last_synced_at INTEGER,
  status         TEXT,
  message        TEXT,
  PRIMARY KEY (source, direction, external_id)
);
CREATE INDEX IF NOT EXISTS idx_sync_map_doc ON sync_map(doc_id);
`;

export const EXPECTED_TABLES = new Set([
  "meta",
  "documents",
  "chunks",
  "chunks_fts",
  "atoms",
  "atoms_fts",
  "action_items",
  "sessions",
  "messages",
  "messages_fts",
  "profile_versions",
  "sync_map",
]);

const COUNT_TABLES = ["documents", "chunks", "atoms", "action_items", "sessions", "messages", "profile_versions"];

export type DB = DatabaseSync;

export interface DocumentRow {
  doc_id: string;
  path: string;
  title: string;
  hash: string;
  mtime: number;
  ingested_at: number;
  status: string;
}

export interface ChunkRow {
  chunk_id: string;
  doc_id: string;
  ord: number;
  text: string;
  ref_path: string;
  token_len: number;
}

export interface AtomRow {
  atom_id: string;
  doc_id: string;
  chunk_id: string;
  type: string;
  content: string;
  salience: number;
  source_ref: string;
  status: string;
  created_at: number;
}

export interface ActionItemRow {
  atom_id: string;
  owner: string | null;
  due: string | null;
  status: string;
  doc_id: string;
  content?: string;
  source_ref?: string;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

export function connect(dbPath: string): DB {
  const con = new DatabaseSync(dbPath);
  con.exec("PRAGMA journal_mode=WAL");
  con.exec("PRAGMA synchronous=NORMAL");
  return con;
}

export function applySchema(con: DB): void {
  con.exec(SCHEMA_SQL);
  const ts = String(now());
  con.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES('schema_version', ?)").run(String(SCHEMA_VERSION));
  con.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES('created_at', ?)").run(ts);
}

export function listTables(con: DB): Set<string> {
  const rows = con.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export function getMeta(con: DB, key: string): string | null {
  const row = con.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function fts5Available(con: DB): boolean {
  try {
    con.exec("CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x)");
    con.exec("DROP TABLE IF EXISTS _fts5_probe");
    return true;
  } catch {
    return false;
  }
}

export function stats(con: DB): Record<string, number> {
  const out: Record<string, number> = {};
  const present = listTables(con);
  for (const t of COUNT_TABLES) {
    if (present.has(t)) {
      out[t] = Number((con.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    }
  }
  return out;
}

export interface InitReport {
  home: string;
  alreadyInitialized: boolean;
  wroteConfig: boolean;
  createdDb: boolean;
  createdDirs: string[];
  seededProfile: string[];
  schemaVersion: number;
}

/** 幂等地初始化记忆库：建目录 + 写 config + 建 schema + 种空 L3 文件。 */
export function initMemory(paths: MemoryPaths): InitReport {
  const already = paths.isInitialized();
  const dbExisted = fs.existsSync(paths.dbFile);
  const cfgExisted = fs.existsSync(paths.configFile);

  const createdDirs = paths.allDirs().filter((d) => !fs.existsSync(d));
  paths.ensureDirs();

  let wroteConfig = false;
  if (!cfgExisted) {
    fs.writeFileSync(paths.configFile, DEFAULT_CONFIG_YAML, "utf-8");
    wroteConfig = true;
  }

  const con = connect(paths.dbFile);
  try {
    applySchema(con);
  } finally {
    con.close();
  }

  const seeded: string[] = [];
  for (const p of [paths.memoryMd, paths.userMd]) {
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, "", "utf-8");
      seeded.push(p);
    }
  }

  return {
    home: paths.home,
    alreadyInitialized: already,
    wroteConfig,
    createdDb: !dbExisted,
    createdDirs,
    seededProfile: seeded,
    schemaVersion: SCHEMA_VERSION,
  };
}

/** 打开已初始化的记忆库；未初始化则报错。 */
export function openStore(paths: MemoryPaths): DB {
  if (!fs.existsSync(paths.dbFile)) {
    throw new StoreError(`记忆库未初始化（缺 ${paths.dbFile}）。先运行 \`docmem init\`。`);
  }
  return connect(paths.dbFile);
}

// ===========================================================================
// 写入 / 读取 / 级联删除 / 下钻
// ===========================================================================

export function insertDocument(
  con: DB,
  o: { docId: string; path: string; title: string; hash: string; mtime: number; status?: string; ingestedAt?: number },
): void {
  con
    .prepare(
      "INSERT OR REPLACE INTO documents(doc_id, path, title, hash, mtime, ingested_at, status) VALUES(?,?,?,?,?,?,?)",
    )
    .run(o.docId, o.path, o.title, o.hash, o.mtime, o.ingestedAt ?? now(), o.status ?? "ingested");
}

export function getDocument(con: DB, docId: string): DocumentRow | null {
  return (con.prepare("SELECT * FROM documents WHERE doc_id=?").get(docId) as DocumentRow | undefined) ?? null;
}

export function setDocumentStatus(con: DB, docId: string, status: string): void {
  con.prepare("UPDATE documents SET status=? WHERE doc_id=?").run(status, docId);
}

/** 列出全部文档（按导入时间），供导出/同步遍历。 */
export function listDocuments(con: DB): DocumentRow[] {
  return con.prepare("SELECT * FROM documents ORDER BY ingested_at, doc_id").all() as unknown as DocumentRow[];
}

/** 按 doc_id 精确，否则按 doc_id 前缀 / path / title 模糊匹配，返回首个文档行。 */
export function findDocument(con: DB, key: string): DocumentRow | null {
  const exact = getDocument(con, key);
  if (exact) return exact;
  const like = `%${key}%`;
  return (
    (con
      .prepare(
        "SELECT * FROM documents WHERE doc_id LIKE ? OR path LIKE ? OR title LIKE ? ORDER BY ingested_at DESC LIMIT 1",
      )
      .get(`${key}%`, like, like) as DocumentRow | undefined) ?? null
  );
}

export function insertChunk(
  con: DB,
  o: { chunkId: string; docId: string; ord: number; text: string; refPath: string; tokenLen: number; ftsText: string },
): number {
  const r = con
    .prepare("INSERT INTO chunks(chunk_id, doc_id, ord, text, ref_path, token_len) VALUES(?,?,?,?,?,?)")
    .run(o.chunkId, o.docId, o.ord, o.text, o.refPath, o.tokenLen);
  const rowid = Number(r.lastInsertRowid);
  con.prepare("INSERT INTO chunks_fts(rowid, text) VALUES(?, ?)").run(rowid, o.ftsText);
  return rowid;
}

export function getChunk(con: DB, chunkId: string): ChunkRow | null {
  return (con.prepare("SELECT * FROM chunks WHERE chunk_id=?").get(chunkId) as ChunkRow | undefined) ?? null;
}

export function listChunks(con: DB, docId: string): ChunkRow[] {
  return con.prepare("SELECT * FROM chunks WHERE doc_id=? ORDER BY ord").all(docId) as unknown as ChunkRow[];
}

export function countChunks(con: DB, docId: string): number {
  return Number((con.prepare("SELECT COUNT(*) AS n FROM chunks WHERE doc_id=?").get(docId) as { n: number }).n);
}

export function insertAtom(
  con: DB,
  o: {
    atomId: string;
    docId: string;
    chunkId: string;
    type: string;
    content: string;
    salience: number;
    sourceRef: string;
    ftsText: string;
    status?: string;
    createdAt?: number;
  },
): number {
  const r = con
    .prepare(
      "INSERT INTO atoms(atom_id, doc_id, chunk_id, type, content, salience, source_ref, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(o.atomId, o.docId, o.chunkId, o.type, o.content, o.salience, o.sourceRef, o.status ?? "active", o.createdAt ?? now());
  const rowid = Number(r.lastInsertRowid);
  con.prepare("INSERT INTO atoms_fts(rowid, content) VALUES(?, ?)").run(rowid, o.ftsText);
  return rowid;
}

export function getAtom(con: DB, atomId: string): AtomRow | null {
  return (con.prepare("SELECT * FROM atoms WHERE atom_id=?").get(atomId) as AtomRow | undefined) ?? null;
}

export function insertActionItem(
  con: DB,
  o: { atomId: string; owner: string | null; due: string | null; status: string; docId: string },
): void {
  con
    .prepare("INSERT OR REPLACE INTO action_items(atom_id, owner, due, status, doc_id) VALUES(?,?,?,?,?)")
    .run(o.atomId, o.owner, o.due, o.status, o.docId);
}

export function listAtoms(
  con: DB,
  o: { docId?: string; type?: string; status?: string; limit?: number } = {},
): AtomRow[] {
  let q = "SELECT * FROM atoms";
  const cond: string[] = [];
  const args: Array<string | number> = [];
  if (o.docId) { cond.push("doc_id=?"); args.push(o.docId); }
  if (o.type) { cond.push("type=?"); args.push(o.type); }
  if (o.status) { cond.push("status=?"); args.push(o.status); }
  if (cond.length) q += " WHERE " + cond.join(" AND ");
  q += " ORDER BY created_at, rowid LIMIT ?";
  args.push(o.limit ?? 100);
  return con.prepare(q).all(...args) as unknown as AtomRow[];
}

export function countAtoms(con: DB, o: { docId?: string } = {}): number {
  if (o.docId) {
    return Number((con.prepare("SELECT COUNT(*) AS n FROM atoms WHERE doc_id=?").get(o.docId) as { n: number }).n);
  }
  return Number((con.prepare("SELECT COUNT(*) AS n FROM atoms").get() as { n: number }).n);
}

/** 跨文档行动项清单（JOIN atoms 取内容），可按 status / owner 过滤。 */
export function listActionItems(
  con: DB,
  o: { status?: string; owner?: string; limit?: number } = {},
): ActionItemRow[] {
  let q =
    "SELECT ai.atom_id, ai.owner, ai.due, ai.status, ai.doc_id, a.content, a.source_ref " +
    "FROM action_items ai JOIN atoms a ON a.atom_id = ai.atom_id";
  const cond: string[] = [];
  const args: Array<string | number> = [];
  if (o.status) { cond.push("ai.status = ?"); args.push(o.status); }
  if (o.owner) { cond.push("ai.owner LIKE ?"); args.push(`%${o.owner}%`); }
  if (cond.length) q += " WHERE " + cond.join(" AND ");
  q += " ORDER BY ai.doc_id, a.rowid LIMIT ?";
  args.push(o.limit ?? 200);
  return con.prepare(q).all(...args) as unknown as ActionItemRow[];
}

/** FTS5 关键词检索 atoms（matchExpr 由 analyze.ftsQuery 生成；bm25 升序=更相关）。 */
export function searchAtoms(con: DB, matchExpr: string | null, limit = 10): Array<AtomRow & { score: number }> {
  if (!matchExpr) return [];
  return con
    .prepare(
      "SELECT a.*, bm25(atoms_fts) AS score FROM atoms_fts f " +
        "JOIN atoms a ON a.rowid = f.rowid WHERE atoms_fts MATCH ? ORDER BY score LIMIT ?",
    )
    .all(matchExpr, limit) as unknown as Array<AtomRow & { score: number }>;
}

/** 把 atom 的 source_ref / atom_id / chunk_id 解析回 L0 chunk 行（含逐字 text）。
 * 这是 L1→L0 可下钻不变量的解析入口：source_ref 常态即 chunk_id，直接命中。 */
export function drillDown(con: DB, ref: string): ChunkRow | null {
  if (!ref) return null;
  const direct = getChunk(con, ref);
  if (direct) return direct;
  const atom = getAtom(con, ref);
  if (atom) return getChunk(con, atom.chunk_id);
  const bySrc = con.prepare("SELECT chunk_id FROM atoms WHERE source_ref=? LIMIT 1").get(ref) as
    | { chunk_id: string }
    | undefined;
  if (bySrc) return getChunk(con, bySrc.chunk_id);
  return null;
}

/** 删除某文档的全部 L0/L1 数据（含 FTS 影子行），用于内容变更后重导。 */
export function deleteDocumentCascade(con: DB, docId: string): void {
  const chunkRowids = (con.prepare("SELECT rowid AS r FROM chunks WHERE doc_id=?").all(docId) as Array<{ r: number }>).map((x) => x.r);
  const atomRowids = (con.prepare("SELECT rowid AS r FROM atoms WHERE doc_id=?").all(docId) as Array<{ r: number }>).map((x) => x.r);
  for (const rid of chunkRowids) con.prepare("DELETE FROM chunks_fts WHERE rowid=?").run(rid);
  for (const rid of atomRowids) con.prepare("DELETE FROM atoms_fts WHERE rowid=?").run(rid);
  con.prepare("DELETE FROM action_items WHERE doc_id=?").run(docId);
  con.prepare("DELETE FROM atoms WHERE doc_id=?").run(docId);
  con.prepare("DELETE FROM chunks WHERE doc_id=?").run(docId);
  con.prepare("DELETE FROM documents WHERE doc_id=?").run(docId);
}

// ===========================================================================
// 外部同步映射（sync_map）：飞书 / Obsidian 等的 external_id ↔ doc_id
// ===========================================================================

export interface SyncMapRow {
  source: string;
  direction: string;
  external_id: string;
  doc_id: string | null;
  content_hash: string | null;
  last_synced_at: number;
  status: string | null;
  message: string | null;
}

/** 防御式建表：兼容尚未 re-init 的旧库（schema < 3）。 */
export function ensureSyncMap(con: DB): void {
  con.exec(
    "CREATE TABLE IF NOT EXISTS sync_map(source TEXT NOT NULL, direction TEXT NOT NULL, external_id TEXT NOT NULL, " +
      "doc_id TEXT, content_hash TEXT, last_synced_at INTEGER, status TEXT, message TEXT, " +
      "PRIMARY KEY (source, direction, external_id))",
  );
}

export function upsertSyncMap(
  con: DB,
  o: {
    source: string;
    direction: string;
    externalId: string;
    docId?: string | null;
    contentHash?: string | null;
    status?: string;
    message?: string | null;
  },
): void {
  con
    .prepare(
      "INSERT OR REPLACE INTO sync_map(source, direction, external_id, doc_id, content_hash, last_synced_at, status, message) VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(o.source, o.direction, o.externalId, o.docId ?? null, o.contentHash ?? null, now(), o.status ?? "ok", o.message ?? null);
}

export function getSyncMap(con: DB, source: string, direction: string, externalId: string): SyncMapRow | null {
  return (
    (con
      .prepare("SELECT * FROM sync_map WHERE source=? AND direction=? AND external_id=?")
      .get(source, direction, externalId) as SyncMapRow | undefined) ?? null
  );
}

/** 按 doc_id 查映射（导出时复用已建的外部文档）。 */
export function getSyncMapByDoc(con: DB, source: string, direction: string, docId: string): SyncMapRow | null {
  return (
    (con
      .prepare("SELECT * FROM sync_map WHERE source=? AND direction=? AND doc_id=?")
      .get(source, direction, docId) as SyncMapRow | undefined) ?? null
  );
}

export function listSyncMap(con: DB, source?: string): SyncMapRow[] {
  if (source) {
    return con.prepare("SELECT * FROM sync_map WHERE source=? ORDER BY last_synced_at DESC").all(source) as unknown as SyncMapRow[];
  }
  return con.prepare("SELECT * FROM sync_map ORDER BY last_synced_at DESC").all() as unknown as SyncMapRow[];
}
