-- docmem SQLite schema（方案 §3）。
-- 全部 IF NOT EXISTS，可重复执行（init 幂等）。
-- 不变量：每条 atom、每行 L2 摘要都带 source_ref，沿 L3→L2→L1→L0 必能下钻回原文。
--
-- ⚠ 对 §3 示例 schema 的一处必要偏离：FTS5 不用 content='...' 外部内容表，而是常规表，
--   由 Python 写入路径显式维护。原因：中文需 jieba 预分词（§6/§10），而 SQL 触发器无法
--   调用分词器。因此基表（chunks.text / atoms.content / messages.content）保留逐字原文，
--   保住 L0 可下钻；FTS 列存放按 bm25_language 分词后的可索引形式（zh→jieba、en→原样），
--   两者 rowid 对齐以便 MATCH 命中后 JOIN 回原文。

-- 维护信息（schema 版本、创建时间等）
CREATE TABLE IF NOT EXISTS meta(
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- =========================================================================
-- L0 原文层
-- =========================================================================
CREATE TABLE IF NOT EXISTS documents(
  doc_id      TEXT PRIMARY KEY,
  path        TEXT,
  title       TEXT,
  hash        TEXT,                       -- 文件内容 hash，用于幂等跳过
  mtime       INTEGER,
  ingested_at INTEGER,
  status      TEXT                         -- new | ingested | summarized | stale
);
CREATE INDEX IF NOT EXISTS idx_documents_hash   ON documents(hash);
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);

CREATE TABLE IF NOT EXISTS chunks(
  chunk_id  TEXT PRIMARY KEY,
  doc_id    TEXT,
  ord       INTEGER,                       -- 文档内顺序
  text      TEXT,                          -- 逐字原文（L0，drill_down 取回的就是它）
  ref_path  TEXT,                          -- refs/<doc_id>/chunk-*.md 卸载路径
  token_len INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, ord);

-- chunks 全文索引（常规 FTS5；rowid 与 chunks.rowid 对齐，由写入路径维护）
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text);

-- chunks 向量索引（sqlite-vec，bge-m3 1024 维）
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
  chunk_id  TEXT,
  embedding FLOAT[1024]
);

-- =========================================================================
-- L1 原子层
-- =========================================================================
CREATE TABLE IF NOT EXISTS atoms(
  atom_id    TEXT PRIMARY KEY,
  doc_id     TEXT,
  chunk_id   TEXT,
  type       TEXT,                          -- fact|decision|action_item|risk|question|entity|term|preference
  content    TEXT,
  salience   REAL,
  source_ref TEXT,                          -- doc_id#chunk_id —— 下钻锚点
  status     TEXT DEFAULT 'active',         -- active | merged | conflict | dropped
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_atoms_doc    ON atoms(doc_id);
CREATE INDEX IF NOT EXISTS idx_atoms_chunk  ON atoms(chunk_id);
CREATE INDEX IF NOT EXISTS idx_atoms_type   ON atoms(type);
CREATE INDEX IF NOT EXISTS idx_atoms_status ON atoms(status);

-- atoms 全文索引（常规 FTS5；rowid 与 atoms.rowid 对齐）
CREATE VIRTUAL TABLE IF NOT EXISTS atoms_fts USING fts5(content);

CREATE VIRTUAL TABLE IF NOT EXISTS atoms_vec USING vec0(
  atom_id   TEXT,
  embedding FLOAT[1024]
);

-- 行动项跟踪（由 type='action_item' 的 atom 派生）
CREATE TABLE IF NOT EXISTS action_items(
  atom_id TEXT PRIMARY KEY,
  owner   TEXT,
  due     TEXT,
  status  TEXT,
  doc_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_action_items_status ON action_items(status);

-- =========================================================================
-- Hermes 式会话全文检索
-- =========================================================================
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

-- messages 全文索引（常规 FTS5；rowid 与 messages.rowid 对齐）
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content);

-- =========================================================================
-- L3 审计：每次蒸馏/合并都留版本，保证可恢复
-- =========================================================================
CREATE TABLE IF NOT EXISTS profile_versions(
  ver      INTEGER PRIMARY KEY AUTOINCREMENT,
  target   TEXT,                            -- memory | user
  snapshot TEXT,                            -- 写入前的完整内容快照
  reason   TEXT,
  ts       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_profile_versions_target ON profile_versions(target, ver);
