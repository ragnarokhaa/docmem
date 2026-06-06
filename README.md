# docmem · 本地工作文档总结 Agent

> 持续读你的工作文档 → 产出结构化摘要 → 把经验沉淀成可复用记忆。
> 文档越读越懂你的项目、术语与偏好，能跨文档追踪决策/行动项、发现前后矛盾，
> **且所有摘要都能 100% 下钻回原文**。

融合两套记忆机制：用 **Hermes** 的「有界冻结顶层 + 廉价全文召回」当门面，
用 **TencentDB Agent Memory** 的「分层金字塔 + 符号化短期记忆 + 混合检索 + 可溯源」当地基。

- **本地优先**：文档与向量都留在本机；只有被抽取的文本发往云端 LLM。
- **全链路可溯源**：每条原子、每行摘要都带 `source_ref`，沿 `L3→L2→L1→L0` 可逐层下钻。
- **治理内建**：写入前去重 + 冲突检测 + 安全扫描；顶层有字符预算、版本化、可回滚。

状态：M0–M4 全部完成，115 个测试通过，默认即跑真实语义向量。

---

## 分层记忆架构

| 层 | 内容 | 存储 |
| :-- | :-- | :-- |
| **L0 原文** | 原始文档 + 切分后的 chunk 全文 | `state.db` + `refs/<doc_id>/chunk-*.md` |
| **L1 原子** | 从每篇抽出的 事实/决策/行动项/风险/未决/实体/术语/偏好，带 `source_ref` | `state.db`（FTS5 + 向量） |
| **L2 摘要** | 单篇结构化摘要（交付物）+ Mermaid 画布，每条带 `[ref]` | `scenarios/*.md` + `canvas/*.mmd` |
| **L3 冻结顶层** | 领域知识（`MEMORY.md`）+ 用户画像（`USER.md`），有字符上限、会话开始注入、版本化 | `profile/MEMORY.md` + `profile/USER.md` |

```mermaid
graph TD
    Doc["本地文档<br/>md/txt/pdf/docx/pptx"] -->|parse+chunk| L0["L0 原文<br/>refs/*.md + chunks"]
    L0 -->|LLM 抽取 + 去重/冲突/安全扫描| L1["L1 原子"]
    L1 -->|聚合 + Mermaid 画布| L2["L2 文档摘要<br/>scenarios/*.md"]
    L2 -->|每 N 条蒸馏 + 容量治理| L3["L3 冻结顶层<br/>MEMORY.md + USER.md"]
    L3 -. 会话开始冻结注入 .-> Ctx(("Agent 上下文"))
    Q["提问 / 总结请求"] --> R1["① FTS5 关键词召回"]
    R1 -->|命中弱| R2["② 混合 BM25+向量+RRF"]
    R2 --> R3["③ 按 ref 下钻 L0 原文"]
    R1 --> Ctx
    R3 --> Ctx
```

**核心不变量**：① 四层 L0/L1/L2/L3；② 每条 atom / 每行 L2 摘要带 `source_ref`，可下钻回原文；
③ L3 有字符上限、会话开始注入、中途不改、溢出按 80% 规则合并并写版本；
④ 召回两段式（先 FTS5 关键词，弱了再 BM25+向量+RRF，再按 ref 下钻）；⑤ 写入前去重 + 冲突检测 + 安全扫描。

---

## 技术栈

- **Python 3.11+**，[uv](https://docs.astral.sh/uv/) 管理依赖。
- **存储**：SQLite + [sqlite-vec](https://github.com/asg017/sqlite-vec)（向量）+ FTS5（全文，中文 jieba 预分词）。
- **LLM（云端）**：`anthropic` SDK 指向 **AICodeMirror**（Anthropic Messages API 兼容）。密钥只从环境变量读取，**不落盘**。
- **Embedding（本地，可插拔）**：`fastembed` 跑 `multilingual-e5-large`（1024 维、多语含中文、无 torch）。

---

## 安装

```bash
git clone <your-repo-url> docmem && cd docmem
uv sync                      # 安装依赖到 .venv（含 editable 的 docmem）
```

设置云端 LLM 密钥（二选一，**切勿写进代码或 config.yaml**）：

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # x-api-key 方案
# 或 ANTHROPIC_AUTH_TOKEN=...            # Bearer 方案
# 本地开发也可 `cp .env.example .env` 后填入，docmem 会自动加载（.env 已 gitignore）
```

首次使用本地 embedding 会下载 `multilingual-e5-large`（约 560MB，之后缓存）。
受限网络若卡在 HuggingFace Xet 协议，加 `HF_HUB_DISABLE_XET=1` 走标准 HTTPS；已下载后可 `HF_HUB_OFFLINE=1` 离线加载。

---

## 快速开始

```bash
uv run docmem init                       # 初始化记忆库（默认 ./.docmem/）
uv run docmem doctor                     # 自检：连通 LLM + 本地 embedding，打印模型信息

uv run docmem ingest ./我的文档/          # 解析→切分→抽原子→治理→索引（文件夹递归）
uv run docmem summarize <doc_id|路径>     # 产出 L2 摘要 + Mermaid 画布（每条带 [ref]）
uv run docmem recall "关键词或问题"        # 两段式召回
uv run docmem ask "项目用什么做存储？"      # 基于召回 + L3 作答，附来源 ref
uv run docmem profile                    # 从近期原子蒸馏 L3 画像（容量治理 + 版本化）
uv run docmem digest --range week        # 跨文档周报
uv run docmem action-items               # 跨文档行动项清单
```

---

## 命令参考

| 命令 | 作用 | 关键参数 |
| :-- | :-- | :-- |
| `init` | 初始化记忆库（建库/目录，幂等） | `--home PATH` |
| `doctor` | 自检：存储 schema、sqlite-vec、FTS5、LLM、embedding、L3 用量 | `--no-llm` `--no-embed` |
| `ingest` | 多格式解析→结构切分→卸载 `refs/`→LLM 抽 L1 原子→去重/冲突/安全→FTS5+向量索引（按文件 hash 幂等） | `<path…>` `--no-llm` |
| `summarize` | 产出 L2 结构化摘要 + Mermaid 画布，写 `scenarios/`，每条带可解析 `[ref]` | `<doc>` `--style` `--no-llm` |
| `drill-down` | 按 `atom_id`/`chunk_id`/`source_ref` 取回 L0 原文 | `<ref>` |
| `recall` | 两段式召回：FTS5 关键词 → 弱了升级 BM25+向量+RRF；标注跨文档矛盾 | `<query>` `--strategy auto\|keyword\|hybrid` `-k N` |
| `ask` | 基于召回片段 + L3 冻结快照作答，每句标 `[ref]`，附矛盾告警 | `<query>` `-k N` |
| `profile` | 从近期 L1 原子蒸馏 L3（`MEMORY.md`/`USER.md`），容量治理 + 版本化 | `--no-llm` |
| `memory` | 手改 L3：`add`/`replace`/`remove`（唯一子串匹配定位） | `<action> <memory\|user>` `--text` `--match` |
| `digest` | 周报/主题摘要，跨文档汇总 | `--range week\|all` `--days N` `--no-llm` |
| `action-items` | 跨文档行动项清单与状态 | `--status` `--owner` |

> 所有命令支持 `--home PATH` 指定记忆库（亦可用环境变量 `DOCMEM_HOME`）。
> `--no-llm` 让 ingest 只建 L0，summarize/profile/digest 走确定性回退（不调云端 LLM）。

---

## 配置（`<记忆库>/config.yaml`）

`docmem init` 会写入带注释的默认配置，可手改。要点：

```yaml
llm:
  provider: anthropic
  base_url: https://api.aicodemirror.com/api/claudecode   # AICodeMirror（Claude Code 镜像）
  model: claude-sonnet-4-6                                 # 填镜像支持的 Claude 模型 ID
  api_key_env: ANTHROPIC_API_KEY                           # 亦回退 ANTHROPIC_AUTH_TOKEN；密钥走环境变量
embedding:
  provider: fastembed            # fastembed（无 torch）| sentence_transformers（可跑 bge-m3，需手装 torch）
  model: multilingual-e5-large   # 1024 维多语
  dimensions: 1024
recall:
  strategy: auto                 # keyword | hybrid | auto
  max_results: 5
  rrf_k: 60
ingest:
  chunk: { mode: structure, max_tokens: 800, overlap: 100 }
  bm25_language: zh              # zh(jieba) | en
governance:
  dedup_cosine: 0.96             # 向量去重阈值（按默认 e5 的 cos 分布标定）
  conflict_cosine_low: 0.90      # 冲突检测「同主题」下界
  conflict_detection: true
  security_scan: true
profile:
  memory_char_limit: 2200        # MEMORY.md 字符硬上限
  user_char_limit: 1375          # USER.md 字符硬上限
  consolidate_threshold: 0.8     # 用量超 80% 先合并再写
```

**环境变量**：`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`（密钥）、`DOCMEM_HOME`（记忆库根）、
`DOCMEM_EMBED_BACKEND=hash|fastembed|sentence_transformers`（覆盖 embedding 后端；`hash` 为离线占位）、
`HF_HUB_DISABLE_XET=1` / `HF_HUB_OFFLINE=1`（模型下载/离线加载）。

---

## 记忆库目录布局（白盒、可直接 `open`）

```
.docmem/
├── config.yaml          # 配置
├── state.db             # SQLite：L0 chunks + L1 atoms + sessions + FTS5 + sqlite-vec
├── refs/<doc_id>/       # L0 原文卸载：source.<ext> + chunk-*.md（100% 可恢复）
├── scenarios/           # L2 摘要（交付物）+ digest-*.md 周报
├── canvas/              # 处理过程的 Mermaid 画布（按 ref 下钻）
├── profile/             # L3 冻结顶层：MEMORY.md + USER.md（有字符上限、版本化）
└── logs/
```

---

## 检索与嵌入说明

- **两段式召回**：先免费的 FTS5 关键词（中文 jieba 预分词）；命中不足时升级到 BM25 + 向量 KNN，用 **RRF** 融合。
- **e5 前缀**：`multilingual-e5-large` 索引内容用 `passage:`、查询用 `query:` 前缀（embedder 内自动处理）。
- **阈值**：`governance.*` 的去重/冲突阈值按默认 e5 的 cosine 分布标定；换模型（如 bge-m3）请按其分布重调。
- **离线/受限网络**：`DOCMEM_EMBED_BACKEND=hash` 用确定性占位向量跑通全链路（非语义，仅供测试/演示）。
- **bge-m3**：fastembed 暂不支持；如需，`uv pip install sentence-transformers` 后设 `embedding.provider: sentence_transformers` + `model: bge-m3`。

---

## 测试

```bash
uv run pytest          # 全程离线、确定性：占位向量 + 假 LLM，不联网、不下载模型
```

覆盖下钻往返不变量、幂等、治理三件套（注入/外泄/隐形 Unicode/去重/冲突）、
JSON 鲁棒解析、RRF 与召回升级、L3 预算（永不超 + 合并 + 版本）、周报与行动项等。

---

## 隐私与安全

- 文档与向量留本地；只有被抽取的文本发往云端 LLM。
- 密钥只从环境变量读取，**不落盘**进代码/配置（`.env` 已 gitignore）。
- 写入 L1/L3 前做安全扫描：提示注入、明文凭据外泄、隐形/双向控制 Unicode 一律拦截。

---

## 设计文档

完整搭建方案见 [`工作文档总结Agent_记忆融合方案.md`](./工作文档总结Agent_记忆融合方案.md)：
分层映射、数据模型、三条核心管线（Ingest / Summarize / Distill / Recall）、里程碑 M0–M4 与验证方案。

## License

MIT
