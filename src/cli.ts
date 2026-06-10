#!/usr/bin/env node
/** docmem 命令行入口（TypeScript 轻量版）。
 *
 * 子命令：init / doctor / ingest / summarize / drill-down / recall / ask / action-items。
 * 公共选项：--home <dir>（默认 ./.docmem，或环境变量 DOCMEM_HOME）。
 */

// 静音 node:sqlite 的 ExperimentalWarning（不影响其他告警）
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
  const txt = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  if (txt.includes("SQLite is an experimental feature")) return;
  (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

import * as fs from "node:fs";
import { parseArgs } from "node:util";

import { Config } from "./config.js";
import { loadDotenv } from "./dotenv.js";
import { DocmemError } from "./errors.js";
import * as ingestmod from "./ingest.js";
import { LLMClient, probe, type LLMLike } from "./llm.js";
import { MemoryPaths } from "./paths.js";
import * as rec from "./recall.js";
import * as store from "./store.js";
import * as summ from "./summarize.js";

// --------------------------------------------------------------------------
// 输出小工具
// --------------------------------------------------------------------------
const ok = (label: string, detail = "") => `  \x1b[32m✓\x1b[0m ${label}` + (detail ? `  ${detail}` : "");
const bad = (label: string, detail = "") => `  \x1b[31m✗\x1b[0m ${label}` + (detail ? `  ${detail}` : "");
const dot = (label: string, detail = "") => `  • ${label}` + (detail ? `  ${detail}` : "");
const section = (title: string) => `\n\x1b[1m${title}\x1b[0m`;

function buildLLM(cfg: Config): LLMClient {
  return new LLMClient(cfg); // 缺密钥即抛 ConfigError
}

/** 读取 L3 冻结顶层（MEMORY.md + USER.md）作为会话级背景注入。 */
function loadL3(paths: MemoryPaths): string {
  const parts: string[] = [];
  for (const p of [paths.memoryMd, paths.userMd]) {
    let t = "";
    try {
      t = fs.readFileSync(p, "utf-8").trim();
    } catch {
      /* 缺文件即空 */
    }
    if (t) parts.push(`## ${p.split("/").pop()}\n${t}`);
  }
  return parts.join("\n\n");
}

function requireStore(paths: MemoryPaths): store.DB | null {
  if (!fs.existsSync(paths.dbFile)) {
    console.log(bad("记忆库未初始化", "先运行 `docmem init`"));
    return null;
  }
  return store.openStore(paths);
}

// --------------------------------------------------------------------------
// init
// --------------------------------------------------------------------------
function cmdInit(home: string | undefined): number {
  const paths = MemoryPaths.resolve(home);
  const report = store.initMemory(paths);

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
  console.log(`\n完成。下一步：\`docmem doctor\` 自检，或编辑 ${paths.configFile}`);
  return 0;
}

// --------------------------------------------------------------------------
// doctor
// --------------------------------------------------------------------------
async function cmdDoctor(home: string | undefined, noLlm: boolean): Promise<number> {
  const paths = MemoryPaths.resolve(home);
  const cfg = Config.load(paths);
  let overallOk = true;

  console.log(section("配置"));
  console.log(dot("记忆库根目录", paths.home));
  console.log(dot("LLM", `${cfg.llm.provider} · ${cfg.llm.model}`));
  console.log(dot("LLM base_url", cfg.llm.baseUrl));
  console.log(dot("召回", `FTS5 关键词（BM25）· 中文 Intl.Segmenter 分词`));

  console.log(section("存储（SQLite + FTS5，node:sqlite 内置）"));
  if (!fs.existsSync(paths.dbFile)) {
    console.log(bad("state.db 不存在", "先运行 `docmem init`"));
    overallOk = false;
  } else {
    try {
      const con = store.openStore(paths);
      try {
        const tables = store.listTables(con);
        const missing = [...store.EXPECTED_TABLES].filter((t) => !tables.has(t));
        if (missing.length) {
          console.log(bad("schema 缺表", missing.sort().join("、")));
          overallOk = false;
        } else {
          console.log(ok("schema 完整", `v${store.getMeta(con, "schema_version")}，${store.EXPECTED_TABLES.size} 张表/虚拟表`));
        }
        console.log(store.fts5Available(con) ? ok("FTS5") : bad("FTS5 不可用"));
        const st = store.stats(con);
        console.log(dot("行数", Object.entries(st).map(([k, v]) => `${k}=${v}`).join("  ")));
      } finally {
        con.close();
      }
    } catch (e) {
      console.log(bad("打开存储失败", e instanceof Error ? e.message : String(e)));
      overallOk = false;
    }
  }

  console.log(section("云端 LLM 自检"));
  if (noLlm) {
    console.log(dot("已跳过", "--no-llm"));
  } else {
    const info = await probe(cfg);
    if (!info.keyPresent) {
      console.log(bad("未找到密钥", info.detail));
      console.log(dot("提示", "设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN（可放 .env）"));
      overallOk = false;
    } else {
      console.log(dot("密钥来源", `${info.keySource}（${info.keyScheme}）`)); // 仅变量名，绝不含密钥值
      if (info.reachable) {
        console.log(ok("连通", info.model + (info.modelServed ? `（服务端: ${info.modelServed}）` : "")));
        console.log(dot("响应", info.detail));
      } else {
        console.log(bad("无法连通", info.detail));
        overallOk = false;
      }
    }
  }

  // L3 用量
  if (fs.existsSync(paths.dbFile)) {
    console.log(section("L3 冻结顶层用量"));
    const targets: Array<[string, string, number]> = [
      [paths.memoryMd, "MEMORY.md", cfg.profile.memoryCharLimit],
      [paths.userMd, "USER.md", cfg.profile.userCharLimit],
    ];
    for (const [file, name, limit] of targets) {
      let chars = 0;
      try {
        chars = fs.readFileSync(file, "utf-8").length;
      } catch {
        /* 缺文件即 0 */
      }
      const pct = limit ? (chars / limit) * 100 : 0;
      const line = `${chars}/${limit} 字（${pct.toFixed(0)}%）`;
      if (chars > limit) {
        console.log(bad(name, line + " 超预算！"));
        overallOk = false;
      } else {
        console.log(dot(name, line));
      }
    }
  }

  console.log(section("结论"));
  console.log(overallOk ? ok("全部检查通过") : bad("存在未通过项（见上）"));
  return overallOk ? 0 : 1;
}

// --------------------------------------------------------------------------
// ingest
// --------------------------------------------------------------------------
async function cmdIngest(home: string | undefined, noLlm: boolean, inputs: string[]): Promise<number> {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  const cfg = Config.load(paths);

  let llm: LLMLike | null = null;
  if (noLlm) {
    console.log(dot("提示", "--no-llm：仅解析+切分+索引 L0，跳过 L1 原子抽取"));
  } else {
    try {
      llm = buildLLM(cfg);
    } catch (e) {
      console.log(bad("云端 LLM 不可用", e instanceof Error ? e.message : String(e)));
      console.log(dot("提示", "设置密钥后重试，或加 --no-llm 仅建 L0（不抽原子）"));
      con.close();
      return 1;
    }
  }

  const warnings: string[] = [];
  let report: ingestmod.IngestReport;
  try {
    report = await ingestmod.ingestPaths(con, paths, cfg, llm, inputs, { logger: (l) => warnings.push(l) });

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
  } finally {
    con.close();
  }

  if (warnings.length) {
    console.log(section("LLM 抽取告警"));
    for (const line of warnings.slice(0, 5)) console.log(dot("", line));
  }
  return ingestmod.reportCounts(report).nError ? 1 : 0;
}

// --------------------------------------------------------------------------
// summarize
// --------------------------------------------------------------------------
async function cmdSummarize(home: string | undefined, noLlm: boolean, doc: string, style?: string): Promise<number> {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  const cfg = Config.load(paths);

  let llm: LLMLike | null = null;
  if (!noLlm) {
    try {
      llm = buildLLM(cfg);
    } catch (e) {
      console.log(bad("云端 LLM 不可用", e instanceof Error ? e.message : String(e)));
      console.log(dot("提示", "加 --no-llm 用确定性回退（按类型分组，仍带 ref）"));
      con.close();
      return 1;
    }
  }

  try {
    let res: summ.SummaryResult;
    try {
      res = await summ.summarizeDocument(con, paths, cfg, llm, doc, { style });
    } catch (e) {
      if (e instanceof DocmemError) {
        console.log(bad("摘要失败", e.message));
        return 1;
      }
      throw e;
    }

    const md = fs.readFileSync(res.scenarioPath, "utf-8");
    const [nLines, withRef, unresolved] = summ.validate(con, md);
    console.log(section("Summarize 结果"));
    console.log(ok("文档", `${res.title}  (${res.docId})`));
    if (res.usedFallback) console.log(dot("模式", "确定性回退（未用 LLM 或解析失败）"));
    console.log(ok("L2 摘要", res.scenarioPath));
    console.log(ok("Mermaid 画布", res.canvasPath));

    console.log(section("ref 校验（L2 → L0 不变量）"));
    if (nLines > 0 && withRef === nLines && unresolved.length === 0) {
      console.log(ok("每条都带可解析 ref", `${withRef}/${nLines} 条，${res.nRefs} 个 ref 均可下钻`));
    } else {
      console.log(bad("ref 校验未通过", `带 ref ${withRef}/${nLines}，无法解析 ${unresolved.length} 个`));
      return 1;
    }

    // 下钻演示（摘要条目 → L0 原文）
    for (const [line, refs] of summ.iterRefLines(md)) {
      if (refs.length === 0) continue;
      const ch = store.drillDown(con, refs[0]);
      console.log(section("下钻演示（摘要条目 → L0 原文）"));
      console.log(dot("摘要条目", line.trim().slice(0, 72)));
      console.log(dot("ref", refs[0]));
      if (ch != null) {
        const text = ch.text ?? "";
        console.log(ok("取回来源 chunk", ch.chunk_id));
        console.log(dot("原文片段", text.split(/\s+/).join(" ").slice(0, 80) + (text.length > 80 ? "…" : "")));
      } else {
        console.log(bad("下钻失败", refs[0]));
      }
      break;
    }
    return 0;
  } finally {
    con.close();
  }
}

// --------------------------------------------------------------------------
// drill-down / recall / ask / action-items
// --------------------------------------------------------------------------
function cmdDrill(home: string | undefined, ref: string): number {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  try {
    const row = store.drillDown(con, ref);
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
    con.close();
  }
}

function cmdRecall(home: string | undefined, query: string, k?: number): number {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  const cfg = Config.load(paths);
  try {
    const result = rec.recall(con, cfg, query, { k });
    console.log(section(`召回（策略：${result.strategyUsed}）`));
    if (result.hits.length === 0) {
      console.log(dot("无命中", "换个关键词，或确认已 ingest"));
      return 0;
    }
    for (const h of result.hits) {
      const flag = h.conflict ? " \x1b[31m⚠冲突\x1b[0m" : "";
      console.log(ok(`[${h.atom.type}] ${h.atom.content.slice(0, 48)}`, `${h.atom.atom_id} · ${h.source} · ${h.score.toFixed(3)}${flag}`));
    }
    if (result.conflicts.length) {
      console.log(section("跨文档矛盾标注"));
      for (const [a, b, note] of result.conflicts) console.log(bad("矛盾", `${a} ↔ ${b}（${note}）`));
    }
    return 0;
  } finally {
    con.close();
  }
}

async function cmdAsk(home: string | undefined, query: string, k?: number): Promise<number> {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  const cfg = Config.load(paths);
  let llm: LLMClient;
  try {
    llm = buildLLM(cfg);
  } catch (e) {
    console.log(bad("云端 LLM 不可用", e instanceof Error ? e.message : String(e)));
    con.close();
    return 1;
  }
  try {
    const res = await rec.answer(con, cfg, llm, query, { l3Text: loadL3(paths), k });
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
    con.close();
  }
}

function cmdActionItems(home: string | undefined, status?: string, owner?: string): number {
  const paths = MemoryPaths.resolve(home);
  const con = requireStore(paths);
  if (con == null) return 1;
  try {
    const rows = store.listActionItems(con, { status, owner });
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
    con.close();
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
