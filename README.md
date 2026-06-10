# docmem · 本地工作文档总结 Agent

> 持续读你的工作文档 → 产出结构化摘要 → 把经验沉淀成可复用记忆。
> 文档越读越懂你的项目、术语与偏好，能跨文档追踪决策/行动项、发现前后矛盾，
> **且所有摘要都能 100% 下钻回原文**。

TypeScript 实现，极致轻量：**运行时只有 1 个 npm 依赖（yaml）**，存储、全文检索、
中文分词、HTTP 客户端全部使用 Node.js 内置能力，安装体积仅几 MB。

- **本地优先**：文档与索引都留在本机；只有被抽取的文本发往云端 LLM。
- **全链路可溯源**：每条原子、每行摘要都带 `source_ref`，沿 `L3→L2→L1→L0` 可逐层下钻。
- **治理内建**：写入前去重 + 冲突检测 + 安全扫描；顶层有字符预算。

## 分层记忆架构

| 层 | 内容 | 存储 |
| :-- | :-- | :-- |
| **L0 原文** | 原始文档 + 切分后的 chunk 全文 | `state.db` + `refs/<doc_id>/chunk-*.md` |
| **L1 原子** | 从每篇抽出的 事实/决策/行动项/风险/未决/实体/术语/偏好，带 `source_ref` | `state.db`（FTS5 全文索引） |
| **L2 摘要** | 单篇结构化摘要（交付物）+ Mermaid 画布，每条带 `[ref]` | `scenarios/*.md` + `canvas/*.mmd` |
| **L3 冻结顶层** | 领域知识（`MEMORY.md`）+ 用户画像（`USER.md`），`ask` 时作为会话级背景注入 | `profile/` |

```mermaid
graph TD
    Doc["本地文档<br/>md/txt"] -->|parse+chunk| L0["L0 原文<br/>refs/*.md + chunks"]
    L0 -->|LLM 抽取 + 去重/冲突/安全扫描| L1["L1 原子"]
    L1 -->|聚合 + Mermaid 画布| L2["L2 文档摘要<br/>scenarios/*.md"]
    L3["L3 冻结顶层<br/>MEMORY.md + USER.md"] -. 会话开始注入 .-> Ctx(("Agent 上下文"))
    Q["提问 / 总结请求"] --> R1["FTS5 关键词召回（BM25）"]
    R1 --> R2["按 ref 下钻 L0 原文"]
    R1 --> Ctx
    R2 --> Ctx
```

**核心不变量**：① 四层 L0/L1/L2/L3；② 每条 atom / 每行 L2 摘要带 `source_ref`，
可下钻回原文（非法 ref 渲染时用 token 重叠兜底挂回最相关原子）；③ 召回走 FTS5
关键词（BM25 排序，中文 `Intl.Segmenter` 预分词）；④ 写入前去重（词集 Jaccard）+
冲突检测（否定极性/星期不一致启发式）+ 安全扫描（注入/外泄/隐形 Unicode）。

## 技术栈

- **Node.js ≥ 22.5**，TypeScript（ESM）。
- **存储**：`node:sqlite`（Node 内置 SQLite，含 FTS5），零原生依赖。
- **中文分词**：`Intl.Segmenter`（Node 自带 ICU），写入与查询两侧一致。
- **LLM（云端）**：原生 `fetch` 调 Anthropic Messages API 兼容端点（默认 AICodeMirror）。
  密钥只从环境变量读取，**不落盘**。
- 唯一运行时依赖：[yaml](https://www.npmjs.com/package/yaml)（解析 `config.yaml`）。

## 安装

```bash
git clone <your-repo-url> docmem && cd docmem
npm install        # 仅 yaml + 开发依赖
npm run build      # tsc → dist/
npm link           # 可选：把 `docmem` 命令装到全局
```

密钥放环境变量或项目根目录 `.env`：

```
ANTHROPIC_API_KEY=...      # 或 ANTHROPIC_AUTH_TOKEN=...（按变量名自动选鉴权头）
```

## 使用

```bash
docmem init                       # 初始化 ./.docmem/（幂等）
docmem doctor                     # 自检：存储 / FTS5 / LLM 连通性
docmem ingest ./docs              # 导入 md/txt：切分→抽原子→治理→入库
docmem ingest ./a.md --no-llm     # 只建 L0（不抽原子）
docmem summarize a.md             # L2 摘要 + Mermaid 画布（每条带 [ref:...]）
docmem recall "网关选型"           # FTS5 关键词召回，含跨文档矛盾标注
docmem ask "周会改到周几了"        # 召回 + LLM 作答（答案带 [ref:atom_id]）
docmem drill-down <ref>           # 任意 ref → L0 原文
docmem action-items --status open # 跨文档行动项清单
```

记忆库目录（`--home` 或 `DOCMEM_HOME` 可改，默认 `./.docmem/`）：

```
.docmem/
├── config.yaml      # 配置（init 时写入默认值，可手改）
├── state.db         # SQLite：documents/chunks/atoms + FTS5
├── refs/<doc_id>/   # L0 原文卸载（source.<ext> + chunk-*.md）
├── scenarios/       # L2 摘要（交付物）
├── canvas/          # Mermaid 画布
└── profile/         # L3 冻结顶层（MEMORY.md + USER.md，ask 时注入）
```

## 配置

`docmem init` 写入带注释的默认 `config.yaml`，常用旋钮：

```yaml
llm:
  base_url: https://api.aicodemirror.com/api/claudecode  # Messages API 兼容端点
  model: claude-sonnet-4-6
recall:
  max_results: 5
ingest:
  chunk: { mode: structure, max_tokens: 800, overlap: 100 }
  bm25_language: zh             # zh | en
governance:
  dedup_jaccard: 0.90           # 词集 Jaccard ≥ 此值判重复
  conflict_jaccard_low: 0.45    # 「同主题」下界，配合否定/星期启发式标矛盾
```

## 开发

```bash
npm test             # vitest（49 个测试，含 mock-LLM 端到端管线，不出网）
npm run build        # tsc
```

代码结构（src/）：`paths → config → analyze(分词) → parse → chunk → security
→ store(SQLite+FTS5) → extract(LLM 抽原子) → govern(去重/冲突/安全) → ingest(编排)
→ summarize(L2) → recall(召回+ask) → cli`。

## 路线图

- L3 蒸馏与容量治理（`profile` / `memory` 命令）
- 周报/主题摘要（`digest`）
- pdf/docx/pptx 解析（可选依赖、懒加载）
- 可选向量召回通道（embedding API）

## License

MIT
