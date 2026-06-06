# 工作文档总结 Agent —— 融合 TencentDB Agent Memory 与 Hermes 记忆机制的搭建方案

> 交付形态：**独立新 Agent 的可执行搭建方案**（供 Claude Code 直接照着 build）
> 技术栈：**Python 优先**（架构语言无关，附 TS/Node 备选说明）
> 输入：**本地文档**（md/txt/pdf/docx/pptx）；**LLM 走云端**（AICodeMirror，Anthropic/Claude 兼容）；**Embedding 走本地**
> 目标产物代号：`docmem`

---

## 0. 一句话目标

做一个能**持续读你的工作文档、产出结构化摘要、并把经验沉淀成可复用记忆**的本地 Agent：
文档越读越多，摘要越来越懂你的项目、术语和偏好，还能跨文档追踪决策与行动项、发现前后矛盾——而且所有摘要都能 100% 下钻回原文。

---

## 1. 调研小结：两套记忆机制各自的长处

### 1.1 TencentDB Agent Memory（腾讯云数据库团队，MIT 开源）

核心理念：**拒绝平铺，走向分层 + 符号化；低层保留证据，高层保留结构；任何摘要都可逆、可溯源。**

- **分层式长期记忆（语义金字塔）**：`L0 原始对话 → L1 原子事实 → L2 场景块 → L3 用户画像`，通过「提取 → 聚合 → 蒸馏」管线逐层上升。平时用高层 Persona 把握方向，要考证时下钻到 L1/L0。
- **符号化短期记忆（上下文卸载）**：长任务里冗长的过程日志被卸载到外部文件 `refs/*.md`，上下文只保留一张高密度的 **Mermaid 任务画布**（带 `node_id`）；要核对细节时按 `node_id` grep 瞬间找回原文。
- **异构存储**：海量事实/日志/轨迹进数据库（全量检索）；画像/场景/画布等高层结构进 Markdown 文件（白盒可调）。
- **混合检索**：BM25 + 向量 + RRF 融合，兼顾关键词与语义。
- **本地后端**：`SQLite + sqlite-vec`，开箱即用。
- 效果：作为 OpenClaw 插件最高省 **61.38% Token**，通过率相对 **+51.52%**；PersonaMem 准确率 48%→76%。

### 1.2 Hermes Agent（Nous Research）的内建记忆

核心理念：**有界、精选、始终在上下文里；省 Token、白盒、可手改；穷尽式召回靠全文检索另开一路。**

- **冻结顶层**：`MEMORY.md`（≈2200 字符/约 800 token，环境/约定/经验）+ `USER.md`（≈1375 字符/约 500 token，用户画像/偏好）。会话开始时作为**冻结快照**注入系统提示词，中途不变（保住 prefix cache）。
- **memory 工具**：`add / replace / remove`，用唯一子串匹配定位条目；没有 `read`（内容已在提示词里）。
- **容量治理**：超过 ~80% 就合并/替换；自动去重；写入前做注入/外泄/隐形 Unicode 的**安全扫描**。
- **Session Search**：所有会话存进 SQLite + **FTS5 全文索引**，按需检索（约 20ms、**不花 LLM**），用于「上周是不是聊过 X」这类回忆。
- 分工：**Memory = 永远在场的关键事实；Session Search = 按需翻历史**。

### 1.3 融合论点（本方案的设计内核）

| 能力 | 取自 | 为什么 |
| :-- | :-- | :-- |
| 有界、白盒、Token 极省的**冻结顶层** | Hermes `MEMORY.md`/`USER.md` | 解决「永远该在上下文里的东西」，且会话内冻结、保 prefix cache |
| 顶层**由金字塔蒸馏而来**，而非纯手搓 | TencentDB `L0→L3` | 顶层有据可溯、可逆，不是黑盒摘要 |
| **符号化短期记忆**处理长文档/批量 | TencentDB 卸载 + Mermaid 画布 | 总结长文/整批文档时不撑爆上下文，按 `node_id` 下钻 |
| **两段式召回**：先 FTS5 关键词，弱了再混合检索 | Hermes FTS5 + TencentDB BM25+向量+RRF | 便宜的先上，必要时才上语义、才花算力 |
| **治理**：去重 / 冲突检测 / 安全扫描 / 容量合并 | Hermes 治理 + TencentDB 去重 | 防止脏数据污染高层、防注入 |
| **全链路可溯源**：每条摘要带 `ref` 指回原 chunk | TencentDB 不变量 | 摘要可信、可下钻、可恢复 |

> 一句话：**用 Hermes 的「有界冻结顶层 + 廉价全文召回」当门面，用 TencentDB 的「分层金字塔 + 符号化短期记忆 + 混合检索 + 可溯源」当地基。**

---

## 2. 融合记忆架构

### 2.1 分层映射（针对「文档总结」场景具体化）

| 层 | 内容（文档场景） | 存储 | 来源机制 |
| :-- | :-- | :-- | :-- |
| **L0 原文层** | 原始文档 + 切分后的 chunk 全文 | `state.db` + `refs/<doc_id>/chunk-*.md` | TencentDB L0 + 卸载；Hermes session DB |
| **L1 原子层** | 从每篇抽出的事实/决策/行动项/风险/未决问题/实体/术语，带 `source_ref` | `state.db`（FTS5 + 向量） | TencentDB L1 |
| **L2 场景/摘要层** | 单篇文档摘要（**交付物**）、跨文档主题/项目摘要 | `scenarios/*.md`（白盒）+ `canvas/*.mmd` | TencentDB L2 + Mermaid 画布 |
| **L3 冻结顶层** | 领域知识（术语表/项目/文档约定/摘要 SOP）+ 用户画像（偏好的摘要格式/长度/语言） | `profile/MEMORY.md` + `profile/USER.md`（有字符上限） | Hermes 顶层 + TencentDB L3 Persona |

### 2.2 数据与召回流向

```mermaid
graph TD
    Doc["📄 本地工作文档<br/>md/txt/pdf/docx/pptx"] -->|parse + chunk| L0["L0 原文<br/>refs/*.md + chunks 表"]
    L0 -->|LLM 抽取 + 去重/安全扫描| L1["L1 原子<br/>fact/decision/action/term ..."]
    L1 -->|聚合 + Mermaid 画布| L2["L2 文档摘要(交付物)<br/>scenarios/*.md"]
    L2 -->|每 N 条蒸馏 + 容量治理| L3["L3 冻结顶层<br/>MEMORY.md + USER.md"]

    L3 -. 会话开始冻结注入 .-> Ctx(("Agent 上下文"))
    Q["用户提问 / 总结请求"] --> R1["① FTS5 关键词召回(廉价)"]
    R1 -->|命中弱| R2["② 混合 BM25+向量+RRF"]
    R2 --> R3["③ 按 ref/node_id 下钻 L0 原文"]
    R1 --> Ctx
    R2 --> Ctx
    R3 --> Ctx

    style L3 fill:#fffbeb,stroke:#f59e0b,stroke-width:2px
    style L2 fill:#eff6ff,stroke:#3b82f6,stroke-width:2px
    style Ctx fill:#f0fdf4,stroke:#22c55e
```

### 2.3 记忆根目录（白盒、可直接 `open`）

```
~/.docmem/
├── config.yaml                 # 配置（见 §6）
├── state.db                    # SQLite：L0 chunks + L1 atoms + sessions + FTS5 + sqlite-vec
├── refs/                       # L0 原文卸载，100% 可恢复
│   └── <doc_id>/
│       ├── source.<ext>        # 原始文件副本（或软链/路径记录）
│       └── chunk-0001.md ...   # 切分原文块，带 chunk_id 头注
├── scenarios/                  # L2 可读摘要（交付物）
│   ├── <doc_id>.md             # 单文档摘要
│   └── topic-<slug>.md         # 跨文档主题/项目摘要
├── canvas/                     # 短期符号记忆：处理过程的 Mermaid 画布
│   └── <run_id>.mmd
├── profile/                    # L3 冻结顶层（有字符上限、版本化）
│   ├── MEMORY.md
│   └── USER.md
└── logs/
```

---

## 3. 数据模型（SQLite，关键表）

```sql
-- L0
CREATE TABLE documents(
  doc_id TEXT PRIMARY KEY, path TEXT, title TEXT,
  hash TEXT, mtime INTEGER, ingested_at INTEGER, status TEXT      -- new|ingested|summarized|stale
);
CREATE TABLE chunks(
  chunk_id TEXT PRIMARY KEY, doc_id TEXT, ord INTEGER,
  text TEXT, ref_path TEXT, token_len INTEGER
);
CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='rowid');
CREATE VIRTUAL TABLE chunks_vec USING vec0(chunk_id TEXT, embedding FLOAT[1024]);

-- L1
CREATE TABLE atoms(
  atom_id TEXT PRIMARY KEY, doc_id TEXT, chunk_id TEXT,
  type TEXT,            -- fact|decision|action_item|risk|question|entity|term|preference
  content TEXT, salience REAL, source_ref TEXT,                   -- doc_id#chunk_id
  status TEXT DEFAULT 'active', created_at INTEGER
);
CREATE VIRTUAL TABLE atoms_fts USING fts5(content, content='atoms', content_rowid='rowid');
CREATE VIRTUAL TABLE atoms_vec USING vec0(atom_id TEXT, embedding FLOAT[1024]);

-- 行动项跟踪（由 type='action_item' 的 atom 派生）
CREATE TABLE action_items(atom_id TEXT PRIMARY KEY, owner TEXT, due TEXT, status TEXT, doc_id TEXT);

-- Hermes 式会话全文检索
CREATE TABLE sessions(session_id TEXT PRIMARY KEY, started_at INTEGER, kind TEXT);
CREATE TABLE messages(msg_id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, ts INTEGER);
CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='rowid');

-- L3 审计（每次蒸馏/合并都留版本，保证可恢复）
CREATE TABLE profile_versions(ver INTEGER PRIMARY KEY, target TEXT, snapshot TEXT, reason TEXT, ts INTEGER);
```

> 不变量（来自 TencentDB）：**每条 `atom`、每行 L2 摘要都带 `source_ref`，沿 `L3 → L2 → L1 → L0` 必须能逐层下钻回原文。** 写测试强校验。

---

## 4. Agent 工具集（function calling）

| 工具 | 作用 | 关键点 |
| :-- | :-- | :-- |
| `ingest(path\|folder)` | 解析→切分→卸载→抽取 L1→去重/安全扫描→索引 | 幂等：按文件 hash 跳过已处理 |
| `summarize(doc_id\|path, style?)` | 产出 L2 摘要 + Mermaid 画布，写 `scenarios/` | 每行摘要带 `[ref]` |
| `recall(query, scope, strategy=auto)` | 两段式召回：FTS5 → 混合 RRF | 返回 atoms + refs |
| `drill_down(ref\|node_id\|atom_id)` | 取回 L0 原文 | grep `node_id` 即得 |
| `digest(range)` | 周报/主题摘要 | 基于 L2 + session search |
| `action_items(filter)` | 跨文档行动项清单与状态 | 派生自 L1 |
| `profile_update()` | 从近期 L1/L2 蒸馏 L3，按 Hermes 容量规则治理 | 版本化、可回滚 |
| `memory(action, target)` | 手动改 L3（`add/replace/remove`，`target=memory\|user`） | Hermes 工具语义，子串匹配 |

---

## 5. 三条核心管线

### 5.1 Ingest（写入，每篇文档）

1. **解析**：md/txt 直读；pdf 用 `pdfplumber`/`pymupdf`；docx 用 `python-docx`；pptx 用 `python-pptx` → 纯文本。
2. **切分**：结构感知（按标题/小节），回退到带重叠的 token 窗口。每个 chunk 落 `refs/<doc_id>/chunk-*.md`，写 `chunks` + FTS5 + 向量。
3. **抽取 L1**：LLM 按 chunk/文档批量输出结构化 JSON 原子列表 `{type, content, source_chunk}`，每条带 `source_ref`。
4. **治理**（融合两套）：向量去重（cosine > 阈值合并/跳过）→ 冲突检测（与既有原子矛盾则打标）→ 安全扫描（注入/外泄/隐形 Unicode）。**只有过了治理的原子才能向上流入 L3。**
5. 入库 `atoms` + FTS5 + 向量。

### 5.2 Summarize（产出 L2 = 交付物）

1. 取该文档的 atoms，按 type 分组。
2. **构建 Mermaid 大纲画布**：小节 → 关键点，每个节点带 `node_id`（=chunk/atom ref）。处理过程中上下文里**只留画布**，不堆原文（符号化短期记忆）。
3. LLM 组织结构化摘要：`TL;DR / 关键决策 / 行动项(owner,due) / 风险与未决 / 实体与术语 / 与历史的关联(矛盾或更新)`，**每条带 `[ref]`**。
4. 写 `scenarios/<doc_id>.md`，留 `canvas/<run_id>.mmd` 供下钻。

> **批量/超长语料**沿用 TencentDB 卸载比例：工作上下文超过 `mild_ratio`(0.5) 温和卸载、超过 `aggressive_ratio`(0.85) 激进卸载，只保留画布 + 原子摘要。

### 5.3 Distill（蒸馏 L3，Hermes 治理）

- 触发：每 N 条新原子 / 每 N 篇新文档（`distill_every_n_atoms`，类比 `persona.triggerEveryN`）。
- LLM 把**稳定、可复用**的内容蒸馏进 `MEMORY.md`（术语表、常出现的项目/实体、文档约定、摘要 SOP）与 `USER.md`（用户身份、偏好的摘要格式/长度/语言、雷区）。
- **容量治理**：超 80% 先合并/替换再写入；字符上限硬约束；每次变更写 `profile_versions`（可回滚——保住 TencentDB「可恢复」不变量）。
- **冻结注入**：会话开始把 `MEMORY.md + USER.md` 渲染进系统提示词（带使用率头部），中途不改；改动落盘、下次会话生效。

### 5.4 Recall（召回策略，每次提问）

1. **永远在场**：L3 冻结快照已在系统提示词里。
2. **先关键词**：FTS5 over `atoms/chunks/messages`（免费、毫秒级）——Hermes session_search 风格。
3. **再升级**：关键词覆盖/分数不足时，跑 BM25 + 向量，**RRF 融合**——TencentDB 风格。
4. **要证据再下钻**：返回 atoms + refs，必要时 `drill_down` 取 L0 原文。

---

## 6. 技术选型（语言无关；Python 为推荐落点）

| 关注点 | 选择 | 备注 |
| :-- | :-- | :-- |
| 语言 | **Python 3.11+** | 文档解析与 AI 生态最全；个人项目迭代快 |
| 解析 | `pdfplumber`/`pymupdf`、`python-docx`、`python-pptx`、`markdown-it-py` | 覆盖混合格式 |
| 存储 | `sqlite3` + `sqlite-vec` + FTS5 | 对齐 TencentDB 本地后端 + Hermes state.db |
| 中文分词/BM25 | FTS5(unicode61) 或 `jieba` 自建 BM25 | `bm25_language: zh\|en` 可配 |
| **LLM（云端）** | `anthropic` SDK 指向 **AICodeMirror**（Anthropic Messages API 兼容） | `base_url=https://api.aicodemirror.com/api/claudecode`；model 填 Claude 模型 ID（如 `claude-sonnet-4-6`）；key 走 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` |
| Embedding | **本地** `fastembed`/`sentence-transformers` 跑 `bge-m3`（1024 维） | ⚠ AICodeMirror 是 Claude/Messages 端点，**无 embedding 接口**；文档本就在本地，向量化放本地、零额外密钥。要纯云端可换独立 embedding 厂商 |
| Agent 循环 | 轻量自写 function-calling 循环 | 不强依赖大框架；可选 LlamaIndex 仅做解析 |
| CLI | `docmem ingest/summarize/ask/digest/profile/doctor` | |

> **TS/Node 备选**：若想直接对照甚至复用 TencentDB 插件代码，可用 Node + `better-sqlite3` + `sqlite-vec`，目录/schema/管线完全一致，仅实现语言不同。

---

## 7. 配置（`config.yaml`，对齐两套系统的旋钮）

```yaml
llm:
  provider: anthropic                                   # Anthropic Messages API 兼容
  base_url: https://api.aicodemirror.com/api/claudecode # AICodeMirror（Claude Code 镜像）
  model: claude-sonnet-4-6                               # 填 mirror 支持的 Claude 模型 ID；docmem doctor 可探测
  api_key_env: ANTHROPIC_API_KEY                         # 亦支持 ANTHROPIC_AUTH_TOKEN；密钥走环境变量，不落盘
embedding:
  provider: local                                       # ⚠ Claude 端点无 embedding 接口，向量化放本地
  model: bge-m3                                          # fastembed / sentence-transformers 本地加载
  dimensions: 1024
  # 改云端 embedding：provider: openai + base_url + 该厂商自己的 key；
  # 仅「远程」BGE-M3 才需 send_dimensions: false，本地无此问题
recall:
  strategy: auto                # keyword | hybrid | auto
  max_results: 5
  rrf_k: 60
ingest:
  chunk: { mode: structure, max_tokens: 800, overlap: 100 }
  bm25_language: zh             # zh(jieba) | en
governance:
  dedup_cosine: 0.92
  conflict_detection: true
  security_scan: true
profile:
  memory_char_limit: 2200
  user_char_limit: 1375
  distill_every_n_atoms: 50
  consolidate_threshold: 0.8
offload:
  enabled: true
  mild_ratio: 0.5
  aggressive_ratio: 0.85
privacy:
  redact_before_cloud: false    # 置 true 时对敏感串做脱敏再发往云端 LLM
```

---

## 8. 分阶段里程碑（Claude Code 可逐段执行，每段含验收标准）

**M0 · 脚手架**
仓库结构、`config.yaml`、SQLite schema、`refs/scenarios/profile` 目录、CLI 骨架、云端 LLM/Embedding 客户端。
✅ 验收：`docmem init` 建好记忆库；`docmem doctor` 能连通 LLM 与 embedding 并打印模型信息。

**M1 · Ingest + L0/L1**
多格式解析、结构化切分、卸载到 `refs/`、LLM 抽原子、去重 + 安全扫描、FTS5 + 向量索引。
✅ 验收：`docmem ingest <folder>` 后 atoms 可查；**任一 atom 都能下钻到来源 chunk 原文**。

**M2 · Summarize + L2 + 画布**
单篇结构化摘要（带 ref）、Mermaid 画布、`scenarios/*.md`。
✅ 验收：摘要每条都带可解析的 `[ref]`；`drill_down` 能精确取回对应原文。

**M3 · 两段式召回 + 问答**
FTS5 → 混合 RRF → 下钻；`docmem ask "…"`。
✅ 验收：关键词与语义两类查询都能命中；跨文档**矛盾**能被标注。

**M4 · L3 蒸馏 + 治理 + 周报**
画像蒸馏（Hermes 容量规则）、冻结快照注入、`digest --week`、行动项跟踪。
✅ 验收：`MEMORY.md/USER.md` 始终不超预算、溢出自动合并、有 `profile_versions` 版本；周报能跨文档汇总。

---

## 9. 验证 / 测试方案

- **下钻往返测试**：随机抽 L2 摘要行 → 其 `ref` 必须能解析到存在的 L0 chunk（核心不变量）。
- **召回评测**：小标注集上比 keyword vs hybrid 的 recall@k，确认升级策略有增益。
- **L3 预算测试**：构造溢出场景，断言永不超限且触发合并、留版本。
- **治理单测**：注入 / 外泄 / 隐形 Unicode 样本必须被拦。
- **幂等测试**：同一文件二次 `ingest` 不产生重复 atom。

---

## 10. 风险与取舍

- **抽取成本**：按 chunk hash 缓存、批量调用，避免重复花 LLM。
- **中文 BM25**：用 jieba，`bm25_language` 可切。
- **Embedding 来源**：AICodeMirror 是 Claude/Messages 端点、不提供 embedding；默认用**本地** `bge-m3` 向量化，无需额外密钥。要纯云端可换独立 embedding 厂商，或退化为 FTS5+BM25 关键词召回（牺牲语义检索与向量去重）。
- **有界顶层会丢细节**：这正是保留 L0–L2 + 下钻的原因——顶层管方向，下层管证据。
- **隐私**：文档留本地，只有被抽取的文本发往云端 LLM；需要时开 `redact_before_cloud` 脱敏。

---

## 11. 给 Claude Code 的启动指令（可直接粘贴）

```text
你是这个项目的实现者。请阅读仓库根目录的《工作文档总结Agent_记忆融合方案.md》，
按其中 §8 的里程碑 M0→M4 顺序实现一个名为 docmem 的本地 Agent。要求：

技术栈：Python 3.11+；存储用 SQLite + sqlite-vec + FTS5。
LLM：用 anthropic SDK 接 AICodeMirror（Anthropic Messages API 兼容），
base_url=https://api.aicodemirror.com/api/claudecode，model 填 Claude 模型 ID，
key 从环境变量 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN 读取（不得写进代码或配置文件）。
Embedding：该 Claude 端点无 embedding 接口，改用本地 bge-m3（fastembed / sentence-transformers）。

必须遵守的架构不变量（来自方案 §2/§3）：
1) 记忆分四层 L0(原文) / L1(原子) / L2(文档摘要) / L3(MEMORY.md+USER.md 冻结顶层)；
2) 每条 atom 和每行 L2 摘要都带 source_ref，能沿 L3→L2→L1→L0 下钻回原文；
3) L3 是有字符上限的冻结快照，会话开始注入、中途不改，溢出按 80% 规则合并并写版本；
4) 召回两段式：先 FTS5 关键词，弱了再 BM25+向量+RRF，再按 ref 下钻；
5) 写入前做去重 + 冲突检测 + 安全扫描。

每个里程碑结束时：跑通对应验收标准（§8），补上 §9 的测试，再进入下一阶段。
先输出 M0 的目录结构与文件清单让我确认，再开始写代码。
```

---

## 12. 参考链接

- TencentDB Agent Memory（GitHub）：https://github.com/Tencent/TencentDB-Agent-Memory
- TencentDB Agent Memory 开源说明（腾讯云开发者社区）：https://cloud.tencent.com/developer/article/2668579
- Agent 记忆服务产品页：https://cloud.tencent.com/product/agm
- Hermes Agent · Persistent Memory 文档：https://hermes-agent.nousresearch.com/docs/user-guide/features/memory
- Hermes Agent（GitHub）：https://github.com/NousResearch/hermes-agent
- PersonaMem 评测集：https://github.com/bowen-upenn/PersonaMem
