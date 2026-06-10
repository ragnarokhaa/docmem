# docmem · 本地工作文档总结 Agent（TypeScript 轻量版）

> 持续读你的工作文档 → 产出结构化摘要 → 把经验沉淀成可复用记忆。
> 跨文档追踪决策/行动项、发现前后矛盾，**且所有摘要都能 100% 下钻回原文**。

本分支是 Python 版（main 分支）的 TypeScript 重写 + 轻量化版本：**运行时只有 1 个 npm 依赖（yaml）**，
其余全部使用 Node 内置能力。安装体积从数 GB（本地 embedding 模型 + 解析库）降到几 MB。

## 轻量化决定（与 Python 版的差异）

| 能力 | Python 版 | TS 轻量版 |
| :-- | :-- | :-- |
| 存储 | sqlite3 + sqlite-vec | **node:sqlite**（Node 22.5+ 内置，含 FTS5） |
| 召回 | 两段式：FTS5 → BM25+向量+RRF | **FTS5 关键词（BM25）**，去掉向量通道 |
| Embedding | fastembed · multilingual-e5-large（约 2GB） | **无**（治理相似度改用词集 Jaccard） |
| 中文分词 | jieba | **Intl.Segmenter**（Node 自带 ICU） |
| LLM 客户端 | anthropic SDK | **原生 fetch** 调 Messages API |
| 文档解析 | md/txt/pdf/docx/pptx | **md/txt**（重型解析库不进默认依赖；pdf/docx/pptx 请先转 md/txt） |
| 范围 | M0–M4 全部 | **核心链路**：ingest → 抽取 → 治理 → 摘要 → 召回 → ask（L3 蒸馏/digest 见路线图） |

不变的核心架构与不变量：

- 四层记忆 **L0 原文 / L1 原子 / L2 摘要 / L3 冻结顶层**；
- 每条 atom、每行 L2 摘要都带 `source_ref`，沿 `L3→L2→L1→L0` 可逐层下钻（`docmem drill-down <ref>`）；
- 写入前治理三件套：**去重 + 冲突检测 + 安全扫描**（注入/外泄/隐形 Unicode）；
- L2 摘要渲染时校验每条 ref，非法 ref 用 token 重叠兜底挂回最相关原子；
- `ask` 会注入 L3 冻结顶层（`profile/MEMORY.md` + `USER.md`）作为会话级背景。

## 安装

要求 Node.js ≥ 22.5（`node:sqlite` 与 `Intl.Segmenter` 需要）。

```bash
git clone <your-repo-url> docmem && cd docmem
npm install        # 仅 yaml + 开发依赖
npm run build      # tsc → dist/
npm link           # 可选：把 `docmem` 命令装到全局
```

密钥放环境变量或项目根目录 `.env`（不落盘进配置/代码）：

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

## 开发

```bash
npm test             # vitest（含 mock-LLM 的端到端管线测试，不出网）
npm run build        # tsc
```

代码结构（src/）：`paths → config → analyze(分词) → parse → chunk → security → store(SQLite+FTS5)
→ extract(LLM 抽原子) → govern(去重/冲突/安全) → ingest(编排) → summarize(L2) → recall(召回+ask) → cli`。

## 路线图（Python 版已有、TS 版待补）

- L3 蒸馏与容量治理（`profile` / `memory` 命令）
- 周报/主题摘要（`digest`）
- pdf/docx/pptx 解析（可选依赖、懒加载）
- 可选向量召回通道（embedding API）

## License

MIT
