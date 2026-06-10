# docmem

docmem 是一个本地优先的工作文档记忆 Agent。它把散落在本机的 Markdown / TXT 文档解析成可检索、可追溯、可下钻的分层记忆，让后续总结、问答、行动项追踪和项目复盘不再只依赖临时聊天上下文。

它的核心目标很明确：

- 把工作文档沉淀为长期记忆，而不是一次性摘要。
- 每条结论都能追溯到原文 chunk，避免“看起来合理但找不到出处”的回答。
- 尽量轻量，本地只依赖 Node.js 内置能力和一个运行时 npm 包。
- 兼容 Anthropic Messages API 风格的云端 LLM，但索引、数据库和原文副本默认留在本机。

## Highlights

- **TypeScript + ESM**：源码使用 TypeScript，构建后通过 `docmem` CLI 运行。
- **极轻运行时**：运行时 npm 依赖只有 `yaml`；SQLite、FTS5、分词、HTTP 请求都使用 Node.js 内置能力。
- **本地优先**：`.docmem/` 保存配置、SQLite 数据库、原文 chunk、摘要、Mermaid 画布和 L3 画像文件。
- **全链路可追溯**：L1 atom、L2 摘要条目和问答结果都带 ref，可用 `docmem drill-down <ref>` 回到 L0 原文。
- **关键词召回优先**：使用 SQLite FTS5 + BM25；中文文本通过 `Intl.Segmenter` 预分词。
- **治理内建**：写入前做去重、冲突标注和安全扫描，降低重复记忆、前后矛盾和提示注入风险。
- **可离线跑基础流程**：`--no-llm` 可只建立 L0 索引或生成确定性摘要，便于测试和低成本整理。

## When To Use It

适合：

- 周报、会议纪要、需求文档、研究笔记、项目复盘等持续增长的工作文本。
- 需要问“之前怎么决定的”“谁负责什么”“这个术语以前怎么定义”的场景。
- 希望把本地资料做成可引用记忆，而不是把整份资料长期丢给聊天窗口。

暂不适合：

- 直接导入 PDF、DOCX、PPTX。当前默认只解析 `.md`、`.markdown`、`.txt`、`.text`，其他格式建议先转成 Markdown 或纯文本。
- 需要高召回语义向量检索的知识库。当前默认召回是 FTS5 关键词检索，路线图里保留可选 embedding 通道。
- 需要多人协作服务端的场景。当前实现是本地 CLI 和本地 `.docmem/` 目录。

## Architecture

docmem 把记忆分为四层：

| Layer | What It Stores | Where It Lives |
| --- | --- | --- |
| **L0 原文层** | 原始文档、结构化切分后的 chunk、可下钻原文 | `state.db` + `refs/<doc_id>/chunk-*.md` |
| **L1 原子层** | fact、decision、action_item、risk、question、entity、term、preference 等结构化 atom | `state.db` + FTS5 |
| **L2 摘要层** | 单文档结构化摘要和 Mermaid 画布，每条摘要带 `[ref:...]` | `scenarios/*.md` + `canvas/*.mmd` |
| **L3 画像层** | 长期领域记忆和用户偏好，问答时作为会话级背景注入 | `profile/MEMORY.md` + `profile/USER.md` |

```mermaid
graph TD
  Doc["本地 md/txt 文档"] --> Parse["parse + chunk"]
  Parse --> L0["L0 原文与 chunk"]
  L0 --> Extract["LLM 抽取 atom<br/>或 --no-llm 只建索引"]
  Extract --> Govern["去重 / 冲突检测 / 安全扫描"]
  Govern --> L1["L1 atoms + FTS5"]
  L1 --> L2["L2 摘要 + Mermaid"]
  L1 --> Recall["recall / ask"]
  L3["L3 MEMORY.md + USER.md"] --> Recall
  Recall --> Drill["drill-down 回到 L0 原文"]
```

关键不变量：

- L1 的每个 atom 都有 `source_ref`。
- L2 的每条 bullet 都必须带可解析 ref；LLM 给出非法 ref 时会尝试兜底挂回最相关 atom 的 `source_ref`。
- `ask` 的回答要求按句标注 `[ref:atom_id]`，且只能基于召回片段作答。

## Requirements

- Node.js `>= 22.5`，建议使用 `>= 22.13`。
- npm。
- 可选：Anthropic Messages API 兼容端点的密钥。

说明：项目使用 Node 内置 `node:sqlite`。Node 官方文档显示该模块在 `v22.5.0` 加入，并在 `v22.13.0` 起不再需要 `--experimental-sqlite` 标志，但仍属于实验/候选稳定性 API。若你使用 `22.5` 到 `22.12`，可能需要：

```bash
export NODE_OPTIONS=--experimental-sqlite
```

## Quick Start

```bash
git clone https://github.com/ragnarokhaa/docmem.git
cd docmem

npm install
npm run build
npm link
```

如果不想全局 link，也可以用 npm script 调 CLI：

```bash
npm run docmem -- --help
```

配置密钥，二选一：

```bash
cp .env.example .env
```

```dotenv
ANTHROPIC_API_KEY=...
# ANTHROPIC_AUTH_TOKEN=...
```

首次初始化记忆库：

```bash
docmem init
docmem doctor
```

一个最小流程：

```bash
docmem ingest ./docs
docmem recall "网关选型"
docmem summarize ./docs/weekly-report.md
docmem ask "周会改到周几了"
```

没有 LLM 密钥时，也可以先只建立 L0 原文索引：

```bash
docmem ingest ./docs --no-llm
docmem summarize ./docs/weekly-report.md --no-llm
```

## Commands

| Command | Purpose |
| --- | --- |
| `docmem init` | 幂等初始化 `.docmem/`：配置、目录、SQLite schema、L3 文件。 |
| `docmem doctor [--no-llm]` | 检查配置、SQLite、FTS5、L3 容量和 LLM 连通性。 |
| `docmem ingest <路径...> [--no-llm]` | 导入文件或目录，解析 md/txt，切分 chunk，抽取 L1 atom，治理后入库。 |
| `docmem summarize <doc> [--style s] [--no-llm]` | 生成 L2 结构化摘要和 Mermaid 画布，并校验每条摘要 ref 可下钻。 |
| `docmem recall <query> [-k n]` | 使用 FTS5/BM25 召回相关 atom，并标注疑似跨文档冲突。 |
| `docmem ask <query> [-k n]` | 召回片段 + L3 背景 + LLM 作答，答案要求带 `[ref:atom_id]`。 |
| `docmem drill-down <ref>` | 将 atom_id、chunk_id 或 source_ref 下钻回 L0 原文 chunk。 |
| `docmem action-items [--status s] [--owner o]` | 查看跨文档行动项，可按状态或负责人过滤。 |

公共选项：

```bash
--home <dir>
```

默认记忆库位置是当前目录下的 `./.docmem/`，也可以用环境变量覆盖：

```bash
export DOCMEM_HOME=/path/to/.docmem
```

## Memory Directory

`docmem init` 会创建如下目录：

```text
.docmem/
├── config.yaml
├── state.db
├── refs/
│   └── <doc_id>/
│       ├── source.<ext>
│       └── chunk-0000.md
├── scenarios/
├── canvas/
├── profile/
│   ├── MEMORY.md
│   └── USER.md
└── logs/
```

这些文件可以整体备份或迁移。`state.db` 是索引和结构化记忆，`refs/` 是可下钻的原文副本，`scenarios/` 和 `canvas/` 是面向阅读的产物。

## Configuration

`docmem init` 会写入带注释的默认 `config.yaml`。常用配置如下：

```yaml
llm:
  provider: anthropic
  base_url: https://api.aicodemirror.com/api/claudecode
  model: claude-sonnet-4-6
  api_key_env: ANTHROPIC_API_KEY
  max_tokens: 4096
  timeout: 60

recall:
  max_results: 5

ingest:
  chunk:
    mode: structure
    max_tokens: 800
    overlap: 100
  bm25_language: zh

governance:
  dedup_jaccard: 0.90
  conflict_jaccard_low: 0.45
  conflict_detection: true
  security_scan: true

profile:
  memory_char_limit: 2200
  user_char_limit: 1375
```

密钥不会写入 `config.yaml`，只从环境变量或 `.env` 读取。

鉴权规则：

- `ANTHROPIC_API_KEY` 使用 `x-api-key` 请求头。
- `ANTHROPIC_AUTH_TOKEN` 使用 `Authorization: Bearer ...` 请求头。
- 若 `config.yaml` 指定了 `llm.api_key_env`，docmem 会先尝试该变量，再回退到上述两个默认变量。

## Data Flow

1. `ingest` 展开输入路径，跳过隐藏文件，只处理支持的文本格式。
2. 每个文档生成稳定 `doc_id`：文件名 slug + 绝对路径 hash。
3. 文档按标题结构切分，回退到带 overlap 的 token 窗口。
4. L0 写入 SQLite 和 `refs/<doc_id>/chunk-*.md`。
5. 有 LLM 时抽取 L1 atom；`--no-llm` 时只保留 L0。
6. 写入前做 Jaccard 去重、启发式冲突检测和安全扫描。
7. `recall` 走 FTS5 查询，按 BM25 命中排序并补充冲突标注。
8. `summarize` 生成 L2 摘要和 Mermaid 画布，并做 ref 校验。
9. `ask` 把召回 atom 和 L3 文本注入上下文，请 LLM 给出带 ref 的回答。

## Privacy And Security

- 默认所有数据库、索引、原文副本和摘要都在本机 `.docmem/`。
- LLM 相关命令会把待抽取或待回答所需的文本片段发送到配置的云端端点。
- `--no-llm` 可避免发送文本，只做本地解析、切分和索引。
- 密钥只从环境变量或 `.env` 读取，不写入 SQLite、配置文件或日志。
- 安全扫描会尝试拦截提示注入、泄漏诱导和隐形 Unicode 等高风险片段，但它是防线之一，不应替代人工审查。

## Supported Inputs

默认支持：

- `.md`
- `.markdown`
- `.txt`
- `.text`

暂不内置：

- `.pdf`
- `.docx`
- `.pptx`

这些格式请先转为 Markdown 或纯文本后再导入。后续可以通过可选依赖和懒加载方式扩展解析能力，避免把大体积解析库放入默认安装路径。

## Development

```bash
npm install
npm run build
npm test
```

测试使用 Vitest。核心端到端测试覆盖：

- ingest 到 summarize 的 L0/L1/L2 流程。
- 每条摘要 ref 可下钻回 L0。
- `--no-llm` 的本地回退路径。
- FTS5 召回、`ask` 上下文拼装和跨文档冲突标注。

源码主路径：

```text
src/
├── cli.ts
├── config.ts
├── dotenv.ts
├── paths.ts
├── parse.ts
├── chunk.ts
├── analyze.ts
├── security.ts
├── store.ts
├── extract.ts
├── govern.ts
├── ingest.ts
├── summarize.ts
├── recall.ts
└── llm.ts
```

## Roadmap

- L3 蒸馏与容量治理命令：更系统地维护 `MEMORY.md` 和 `USER.md`。
- 周报/主题摘要：面向一组文档生成跨文档 digest。
- 可选文档解析器：以懒加载方式支持 PDF、DOCX、PPTX。
- 可选向量召回：保留轻量默认路径，同时允许接入 embedding API。
- 会话记忆：把交互过程写入 `sessions/messages` 并加入可控召回。

## License

MIT
