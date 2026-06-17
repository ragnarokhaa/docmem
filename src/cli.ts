#!/usr/bin/env node
/** docmem 命令行入口（TypeScript 轻量版）。
 *
 * 子命令：init / doctor / ingest / summarize / drill-down / recall / ask / action-items。
 * 公共选项：--home <dir>（默认 ./.docmem，或环境变量 DOCMEM_HOME）。
 *
 * 本文件只负责「解析参数 → 调用 Engine → 渲染输出」；业务逻辑全部在 ./engine.ts，
 * 因此 TUI / Obsidian / 飞书适配器可复用同一个 Engine。
 */

// 静音 node:sqlite 的 ExperimentalWarning（不影响其他告警）
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
  const txt = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  if (txt.includes("SQLite is an experimental feature")) return;
  (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

import { parseArgs } from "node:util";

import * as feishu from "./adapters/feishu/index.js";
import * as obsidian from "./adapters/obsidian.js";
import { loadDotenv } from "./dotenv.js";
import { Engine } from "./engine.js";
import { ConfigError, DocmemError, StoreError } from "./errors.js";
import { reportCounts } from "./ingest.js";

// --------------------------------------------------------------------------
// 输出小工具
// --------------------------------------------------------------------------
const ok = (label: string, detail = "") => `  \x1b[32m✓\x1b[0m ${label}` + (detail ? `  ${detail}` : "");
const bad = (label: string, detail = "") => `  \x1b[31m✗\x1b[0m ${label}` + (detail ? `  ${detail}` : "");
const dot = (label: string, detail = "") => `  • ${label}` + (detail ? `  ${detail}` : "");
const section = (title: string) => `\n\x1b[1m${title}\x1b[0m`;

/** 打开已初始化的记忆库；未初始化则打印友好提示并返回 null（沿用旧 requireStore 的 UX）。 */
function openEngine(home: string | undefined): Engine | null {
  try {
    return Engine.open({ home });
  } catch (e) {
    if (e instanceof StoreError) {
      console.log(bad("记忆库未初始化", "先运行 `docmem init`"));
      return null;
    }
    throw e;
  }
}

// --------------------------------------------------------------------------
// init
// --------------------------------------------------------------------------
function cmdInit(home: string | undefined): number {
  const report = Engine.init({ home });

  console.log(section("docmem init"));
  console.log(dot("记忆库根目录", report.home));
  if (report.alreadyInitialized) console.log(ok("已是初始化状态（幂等，无破坏）"));
  const subCreated = report.createdDirs.filter((d) => d !== report.home);
  if (subCreated.length) {
    console.log(ok("创建子目录", subCreated.map((d) => d.split("/").pop() + "/").join("、")));
  } else {
    console.log(dot("子目录", "已存在"));
  }
  console.log(report.wroteConfig ? ok("写入 config.yaml") : dot("config.yaml", "已存在，未覆盖"));
  console.log(report.createdDb ? ok("创建 state.db + schema") : dot("state.db", "已存在，schema 已对齐"));
  if (report.seededProfile.length) {
    console.log(ok("初始化 L3 文件", report.seededProfile.map((p) => p.split("/").pop()).join("、")));
  }
  console.log(dot(`schema 版本 v${report.schemaVersion}`));
  console.log(`\n完成。下一步：\`docmem doctor\` 自检，或编辑 ${report.home}/config.yaml`);
  return 0;
}

// --------------------------------------------------------------------------
// doctor
// --------------------------------------------------------------------------
async function cmdDoctor(home: string | undefined, noLlm: boolean): Promise<number> {
  const rep = await Engine.doctor({ home, noLlm });

  console.log(section("配置"));
  console.log(dot("记忆库根目录", rep.home));
  console.log(dot("LLM", `${rep.llm.provider} · ${rep.llm.model}`));
  console.log(dot("LLM base_url", rep.llm.baseUrl));
  console.log(dot("召回", `FTS5 关键词（BM25）· 中文 Intl.Segmenter 分词`));

  console.log(section("存储（SQLite + FTS5，node:sqlite 内置）"));
  const st = rep.storage;
  if (!st.dbExists) {
    console.log(bad("state.db 不存在", "先运行 `docmem init`"));
  } else if (st.openError != null) {
    console.log(bad("打开存储失败", st.openError));
  } else {
    if (st.schemaComplete) {
      console.log(ok("schema 完整", `v${st.schemaVersion}，${st.expectedTableCount} 张表/虚拟表`));
    } else {
      console.log(bad("schema 缺表", (st.missingTables ?? []).join("、")));
    }
    console.log(st.fts5 ? ok("FTS5") : bad("FTS5 不可用"));
    console.log(dot("行数", Object.entries(st.stats ?? {}).map(([k, v]) => `${k}=${v}`).join("  ")));
  }

  console.log(section("云端 LLM 自检"));
  if (rep.noLlm) {
    console.log(dot("已跳过", "--no-llm"));
  } else {
    const info = rep.llmProbe!;
    if (!info.keyPresent) {
      console.log(bad("未找到密钥", info.detail));
      console.log(dot("提示", "设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN（可放 .env）"));
    } else {
      console.log(dot("密钥来源", `${info.keySource}（${info.keyScheme}）`)); // 仅变量名，绝不含密钥值
      if (info.reachable) {
        console.log(ok("连通", info.model + (info.modelServed ? `（服务端: ${info.modelServed}）` : "")));
        console.log(dot("响应", info.detail));
      } else {
        console.log(bad("无法连通", info.detail));
      }
    }
  }

  if (rep.l3.length) {
    console.log(section("L3 冻结顶层用量"));
    for (const u of rep.l3) {
      const pct = u.limit ? (u.chars / u.limit) * 100 : 0;
      const line = `${u.chars}/${u.limit} 字（${pct.toFixed(0)}%）`;
      if (u.over) console.log(bad(u.name, line + " 超预算！"));
      else console.log(dot(u.name, line));
    }
  }

  console.log(section("集成"));
  if (!rep.obsidian.configured) {
    console.log(dot("Obsidian", "未配置 vault_path"));
  } else if (rep.obsidian.exists) {
    console.log(ok("Obsidian Vault", rep.obsidian.vaultPath));
  } else {
    console.log(bad("Obsidian Vault 路径不存在", rep.obsidian.vaultPath));
  }
  if (!rep.feishu.credsPresent) {
    console.log(dot("飞书", rep.feishu.detail));
  } else if (rep.feishu.reachable == null) {
    console.log(dot("飞书", "已配置凭证（--no-llm 跳过连通性探测）"));
  } else if (rep.feishu.reachable) {
    console.log(ok("飞书连通", rep.feishu.detail));
  } else {
    console.log(bad("飞书无法连通", rep.feishu.detail));
  }

  console.log(section("结论"));
  console.log(rep.overallOk ? ok("全部检查通过") : bad("存在未通过项（见上）"));
  return rep.overallOk ? 0 : 1;
}

// --------------------------------------------------------------------------
// ingest
// --------------------------------------------------------------------------
async function cmdIngest(home: string | undefined, noLlm: boolean, inputs: string[]): Promise<number> {
  const eng = openEngine(home);
  if (eng == null) return 1;

  if (noLlm) {
    console.log(dot("提示", "--no-llm：仅解析+切分+索引 L0，跳过 L1 原子抽取"));
  }

  const warnings: string[] = [];
  try {
    let report;
    try {
      report = await eng.ingest(inputs, { noLlm, logger: (l) => warnings.push(l) });
    } catch (e) {
      if (e instanceof ConfigError) {
        console.log(bad("云端 LLM 不可用", e.message));
        console.log(dot("提示", "设置密钥后重试，或加 --no-llm 仅建 L0（不抽原子）"));
        return 1;
      }
      throw e;
    }

    console.log(section("Ingest 结果"));
    if (report.docs.length === 0) console.log(dot("无可处理文件", "支持 md/txt"));
    for (const d of report.docs) {
      const name = d.path.split("/").pop()!;
      if (d.status === "skipped") {
        console.log(dot(name, `未变更，跳过（已有 ${d.nAtoms} 原子）`));
      } else if (d.status === "error") {
        console.log(bad(name, d.error));
      } else {
        const tag = d.status === "reingested" ? "重导" : "导入";
        console.log(ok(name, `${tag}：${d.nChunks} chunk → ${d.nAtoms} atom`));
        const extra = [
          ...Object.entries(d.byType).map(([t, n]) => `${t}=${n}`),
          d.deduped ? `去重 ${d.deduped}` : "",
          d.dropped ? `安全拦截 ${d.dropped}` : "",
          d.conflicts ? `⚠冲突 ${d.conflicts}` : "",
        ].filter(Boolean);
        if (extra.length) console.log(dot("", extra.join("  ")));
      }
    }

    if (warnings.length) {
      console.log(section("LLM 抽取告警"));
      for (const line of warnings.slice(0, 5)) console.log(dot("", line));
    }
    return reportCounts(report).nError ? 1 : 0;
  } finally {
    eng.close();
  }
}

// --------------------------------------------------------------------------
// summarize
// --------------------------------------------------------------------------
async function cmdSummarize(home: string | undefined, noLlm: boolean, doc: string, style?: string): Promise<number> {
  const eng = openEngine(home);
  if (eng == null) return 1;

  try {
    let outcome;
    try {
      outcome = await eng.summarize(doc, { noLlm, style });
    } catch (e) {
      if (e instanceof ConfigError) {
        console.log(bad("云端 LLM 不可用", e.message));
        console.log(dot("提示", "加 --no-llm 用确定性回退（按类型分组，仍带 ref）"));
        return 1;
      }
      if (e instanceof DocmemError) {
        console.log(bad("摘要失败", e.message));
        return 1;
      }
      throw e;
    }

    const { result: res, validation } = outcome;
    console.log(section("Summarize 结果"));
    console.log(ok("文档", `${res.title}  (${res.docId})`));
    if (res.usedFallback) console.log(dot("模式", "确定性回退（未用 LLM 或解析失败）"));
    console.log(ok("L2 摘要", res.scenarioPath));
    console.log(ok("Mermaid 画布", res.canvasPath));

    console.log(section("ref 校验（L2 → L0 不变量）"));
    if (validation.nLines > 0 && validation.withRef === validation.nLines && validation.unresolved.length === 0) {
      console.log(ok("每条都带可解析 ref", `${validation.withRef}/${validation.nLines} 条，${res.nRefs} 个 ref 均可下钻`));
    } else {
      console.log(
        bad("ref 校验未通过", `带 ref ${validation.withRef}/${validation.nLines}，无法解析 ${validation.unresolved.length} 个`),
      );
      return 1;
    }

    // 下钻演示（摘要条目 → L0 原文）
    if (outcome.drill != null) {
      const d = outcome.drill;
      console.log(section("下钻演示（摘要条目 → L0 原文）"));
      console.log(dot("摘要条目", d.line.trim().slice(0, 72)));
      console.log(dot("ref", d.ref));
      if (d.chunk != null) {
        const text = d.chunk.text ?? "";
        console.log(ok("取回来源 chunk", d.chunk.chunk_id));
        console.log(dot("原文片段", text.split(/\s+/).join(" ").slice(0, 80) + (text.length > 80 ? "…" : "")));
      } else {
        console.log(bad("下钻失败", d.ref));
      }
    }
    return 0;
  } finally {
    eng.close();
  }
}

// --------------------------------------------------------------------------
// drill-down / recall / ask / action-items
// --------------------------------------------------------------------------
function cmdDrill(home: string | undefined, ref: string): number {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    const row = eng.drillDown(ref);
    if (row == null) {
      console.log(bad("未找到", `ref=${ref} 无法解析到 chunk`));
      return 1;
    }
    console.log(section("下钻结果"));
    console.log(dot("chunk_id", row.chunk_id));
    console.log(dot("doc_id", row.doc_id));
    console.log(dot("ref_path", row.ref_path));
    console.log(section("L0 原文"));
    console.log(row.text);
    return 0;
  } finally {
    eng.close();
  }
}

function cmdRecall(home: string | undefined, query: string, k?: number): number {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    const result = eng.recall(query, { k });
    console.log(section(`召回（策略：${result.strategyUsed}）`));
    if (result.hits.length === 0) {
      console.log(dot("无命中", "换个关键词，或确认已 ingest"));
      return 0;
    }
    for (const h of result.hits) {
      const flag = h.conflict ? " \x1b[31m⚠冲突\x1b[0m" : "";
      console.log(
        ok(`[${h.atom.type}] ${h.atom.content.slice(0, 48)}`, `${h.atom.atom_id} · ${h.source} · ${h.score.toFixed(3)}${flag}`),
      );
    }
    if (result.conflicts.length) {
      console.log(section("跨文档矛盾标注"));
      for (const [a, b, note] of result.conflicts) console.log(bad("矛盾", `${a} ↔ ${b}（${note}）`));
    }
    return 0;
  } finally {
    eng.close();
  }
}

async function cmdAsk(home: string | undefined, query: string, k?: number): Promise<number> {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    let res;
    try {
      res = await eng.ask(query, { k });
    } catch (e) {
      if (e instanceof ConfigError) {
        console.log(bad("云端 LLM 不可用", e.message));
        return 1;
      }
      throw e;
    }
    console.log(section("回答"));
    console.log(res.answer);
    console.log(section(`来源（召回策略：${res.recall.strategyUsed}）`));
    if (res.recall.hits.length === 0) console.log(dot("（无召回片段）"));
    for (const h of res.recall.hits) {
      console.log(dot(h.atom.atom_id, h.atom.content.slice(0, 48) + (h.conflict ? " ⚠冲突" : "")));
    }
    if (res.recall.conflicts.length) {
      console.log(section("⚠ 跨文档矛盾"));
      for (const [a, b, note] of res.recall.conflicts) console.log(bad("矛盾", `${a} ↔ ${b}（${note}）`));
    }
    return 0;
  } finally {
    eng.close();
  }
}

async function cmdObsidian(
  home: string | undefined,
  action: string,
  opts: { vault?: string; noLlm: boolean },
): Promise<number> {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    const vaultPath = opts.vault ?? eng.cfg.obsidian.vaultPath;
    if (!vaultPath) {
      console.log(bad("未配置 Vault", "在 config.yaml 设 obsidian.vault_path，或用 --vault <路径>"));
      return 1;
    }

    if (action === "import") {
      const useNoLlm = opts.noLlm || !eng.hasCredential();
      console.log(section("Obsidian 导入"));
      console.log(dot("Vault", vaultPath));
      if (useNoLlm) console.log(dot("提示", "无密钥或 --no-llm：仅建 L0，跳过 L1 抽取"));
      let r: Awaited<ReturnType<typeof obsidian.importVault>>;
      try {
        r = await obsidian.importVault(eng, { vaultPath: opts.vault, noLlm: useNoLlm });
      } catch (e) {
        if (e instanceof DocmemError) {
          console.log(bad("导入失败", e.message));
          return 1;
        }
        throw e;
      }
      const c = reportCounts(r.report);
      console.log(ok("扫描文件", `${r.files.length} 个`));
      console.log(
        ok("结果", `导入 ${c.nIngested} · 跳过 ${c.nSkipped} · 失败 ${c.nError} · ${c.totalChunks} chunk / ${c.totalAtoms} atom`),
      );
      for (const d of r.report.docs.filter((x) => x.status === "error")) {
        console.log(bad(d.path.split("/").pop()!, d.error));
      }
      return c.nError ? 1 : 0;
    }

    if (action === "export") {
      console.log(section("Obsidian 导出"));
      console.log(dot("Vault", vaultPath));
      let res: obsidian.ExportResult;
      try {
        res = obsidian.exportVault(eng, { vaultPath: opts.vault });
      } catch (e) {
        if (e instanceof DocmemError) {
          console.log(bad("导出失败", e.message));
          return 1;
        }
        throw e;
      }
      console.log(ok("写回摘要", `${res.summaries.length} 篇`));
      console.log(ok("写回画布", `${res.canvases.length} 个`));
      if (res.mirroredChunks) console.log(dot("镜像 chunk", `${res.mirroredChunks} 个（供 [[wikilink]] 解析）`));
      console.log(dot("输出目录", res.outDir));
      if (res.summaries.length === 0) console.log(dot("提示", "暂无可导出的 L2 摘要，先 `docmem summarize <doc>`"));
      return 0;
    }

    console.log(bad("未知子命令", `obsidian ${action || "(空)"}（支持 import | export）`));
    return 1;
  } finally {
    eng.close();
  }
}

async function cmdFeishu(
  home: string | undefined,
  action: string,
  opts: { docs?: string[]; noLlm: boolean },
): Promise<number> {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    let client;
    try {
      client = feishu.clientFromEnv(eng.cfg.feishu);
    } catch (e) {
      console.log(bad("飞书凭证缺失", e instanceof Error ? e.message : String(e)));
      return 1;
    }

    if (action === "import") {
      const useNoLlm = opts.noLlm || !eng.hasCredential();
      console.log(section("飞书导入"));
      if (useNoLlm) console.log(dot("提示", "无 LLM 密钥或 --no-llm：仅建 L0，跳过 L1 抽取"));
      let r: Awaited<ReturnType<typeof feishu.importFeishu>>;
      try {
        r = await feishu.importFeishu(eng, client, { documentIds: opts.docs, noLlm: useNoLlm });
      } catch (e) {
        if (e instanceof DocmemError) {
          console.log(bad("导入失败", e.message));
          return 1;
        }
        throw e;
      }
      const c = reportCounts(r.report);
      console.log(ok("拉取文档", `${r.files.length} 篇`));
      console.log(
        ok("结果", `导入 ${c.nIngested} · 跳过 ${c.nSkipped} · 失败 ${c.nError} · ${c.totalChunks} chunk / ${c.totalAtoms} atom`),
      );
      for (const d of r.report.docs.filter((x) => x.status === "error")) {
        console.log(bad(d.path.split("/").pop()!, d.error));
      }
      return c.nError ? 1 : 0;
    }

    if (action === "export") {
      console.log(section("飞书导出"));
      let res: feishu.FeishuExportResult;
      try {
        res = await feishu.exportFeishu(eng, client);
      } catch (e) {
        if (e instanceof DocmemError) {
          console.log(bad("导出失败", e.message));
          return 1;
        }
        throw e;
      }
      console.log(ok("已写回", `${res.exported.length} 篇（新建 ${res.exported.filter((x) => x.created).length}）`));
      for (const x of res.exported.slice(0, 10)) {
        console.log(dot(x.docId, `${x.created ? "新建" : "覆盖"} → ${x.documentId}`));
      }
      if (res.exported.length === 0) {
        console.log(dot("提示", "无可导出的 L2 摘要（先 `docmem summarize`），或都是飞书导入来的文档"));
      }
      return 0;
    }

    console.log(bad("未知子命令", `feishu ${action || "(空)"}（支持 import | export）`));
    return 1;
  } finally {
    eng.close();
  }
}

function cmdActionItems(home: string | undefined, status?: string, owner?: string): number {
  const eng = openEngine(home);
  if (eng == null) return 1;
  try {
    const rows = eng.actionItems({ status, owner });
    console.log(section("行动项"));
    if (rows.length === 0) {
      console.log(dot("（无）"));
      return 0;
    }
    for (const r of rows) {
      const meta = [r.owner ? `owner: ${r.owner}` : "", r.due ? `due: ${r.due}` : "", r.status].filter(Boolean).join(" · ");
      console.log(dot(`[${r.status}] ${(r.content ?? "").slice(0, 60)}`, `${r.atom_id}${meta ? ` · ${meta}` : ""}`));
    }
    return 0;
  } finally {
    eng.close();
  }
}

// --------------------------------------------------------------------------
// 入口
// --------------------------------------------------------------------------
const USAGE = `docmem — 本地工作文档总结 Agent（TypeScript 轻量版）

用法：docmem <command> [选项]

命令：
  init                         初始化记忆库（建库建目录，幂等）
  doctor [--no-llm]            自检：存储 / FTS5 / 云端 LLM 连通性
  ingest <路径...> [--no-llm]  导入 md/txt：切分→抽原子→治理→入库
  summarize <doc> [--style s] [--no-llm]
                               生成 L2 摘要 + Mermaid 画布（每条带 ref）
  drill-down <ref>             ref（atom_id/chunk_id/source_ref）→ L0 原文
  recall <query> [-k n]        FTS5 关键词召回（BM25），含矛盾标注
  ask <query> [-k n]           召回 + LLM 作答（答案带 [ref:atom_id]）
  action-items [--status s] [--owner o]
                               跨文档行动项清单
  tui                          启动交互式 TUI（前台单进程服务）
  obsidian <import|export> [--vault <路径>]
                               Obsidian Vault：导入为记忆 / 把 L2 摘要写回 Vault
  feishu <import|export> [--doc <id>...]
                               飞书云文档：导入为记忆 / 把 L2 摘要写回飞书

公共选项：--home <dir>   记忆库根目录（默认 ./.docmem，或 $DOCMEM_HOME）
`;

async function main(): Promise<number> {
  loadDotenv();
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(USAGE);
    return cmd ? 0 : 1;
  }

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      home: { type: "string" },
      "no-llm": { type: "boolean", default: false },
      style: { type: "string" },
      k: { type: "string" },
      status: { type: "string" },
      owner: { type: "string" },
      vault: { type: "string" },
      doc: { type: "string", multiple: true },
    },
  });
  const home = values.home;
  const noLlm = values["no-llm"] ?? false;
  const k = values.k != null ? Number(values.k) : undefined;

  try {
    switch (cmd) {
      case "init":
        return cmdInit(home);
      case "doctor":
        return await cmdDoctor(home, noLlm);
      case "ingest":
        if (positionals.length === 0) {
          console.log(bad("缺少输入路径", "用法：docmem ingest <文件或文件夹...>"));
          return 1;
        }
        return await cmdIngest(home, noLlm, positionals);
      case "summarize":
        if (positionals.length === 0) {
          console.log(bad("缺少文档标识", "用法：docmem summarize <doc_id|路径|标题>"));
          return 1;
        }
        return await cmdSummarize(home, noLlm, positionals[0], values.style);
      case "drill-down":
        if (positionals.length === 0) {
          console.log(bad("缺少 ref", "用法：docmem drill-down <ref>"));
          return 1;
        }
        return cmdDrill(home, positionals[0]);
      case "recall":
        if (positionals.length === 0) {
          console.log(bad("缺少查询", "用法：docmem recall <query>"));
          return 1;
        }
        return cmdRecall(home, positionals.join(" "), k);
      case "ask":
        if (positionals.length === 0) {
          console.log(bad("缺少问题", "用法：docmem ask <query>"));
          return 1;
        }
        return await cmdAsk(home, positionals.join(" "), k);
      case "action-items":
        return cmdActionItems(home, values.status, values.owner);
      case "tui": {
        const { runTui } = await import("./tui/app.js");
        return await runTui({ home });
      }
      case "obsidian":
        return await cmdObsidian(home, positionals[0] ?? "", { vault: values.vault, noLlm });
      case "feishu":
        return await cmdFeishu(home, positionals[0] ?? "", { docs: values.doc, noLlm });
      default:
        console.log(bad("未知命令", cmd));
        console.log(USAGE);
        return 1;
    }
  } catch (e) {
    if (e instanceof DocmemError) {
      console.log(bad(e.name, e.message));
      return 1;
    }
    throw e;
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
