/** docmem Engine：统一内核门面。
 *
 * 把「解析路径 → 加载配置 → 打开存储 → 构建 LLM → 调用管线」这套编排收敛到一处，
 * 只返回结构化数据、绝不打印。CLI、TUI 以及后续 Obsidian / 飞书适配器都复用同一个 Engine，
 * 从而让「逻辑」与「界面」彻底解耦（重构 P0 的地基）。
 *
 * 生命周期：
 *   - Engine.init(opts)    幂等初始化记忆库（无需库已存在）。
 *   - Engine.doctor(opts)  自检（容忍未初始化，返回结构化报告，绝不抛）。
 *   - Engine.open(opts)    打开已初始化的库，得到持有连接的实例；用完务必 close()。
 */

import * as fs from "node:fs";

import { probeFeishu } from "./adapters/feishu/index.js";
import { Config } from "./config.js";
import * as ingestmod from "./ingest.js";
import type { IngestReport } from "./ingest.js";
import { LLMClient, probe, type LLMInfo, type LLMLike } from "./llm.js";
import { MemoryPaths } from "./paths.js";
import * as rec from "./recall.js";
import type { AskResult, RecallResult } from "./recall.js";
import * as store from "./store.js";
import type { ActionItemRow, ChunkRow, DB, InitReport } from "./store.js";
import * as summ from "./summarize.js";
import type { SummaryResult } from "./summarize.js";

export interface EngineOptions {
  home?: string | null;
  /** 注入自定义 LLM（测试或自带客户端的适配器用）；不传则按 config 懒构建。 */
  llm?: LLMLike | null;
}

// --------------------------------------------------------------------------
// doctor 报告（结构化，呈现层据此渲染，overallOk 与旧 CLI 行为一致）
// --------------------------------------------------------------------------
export interface DoctorStorage {
  dbExists: boolean;
  opened: boolean;
  openError?: string;
  schemaComplete?: boolean;
  missingTables?: string[];
  schemaVersion?: string | null;
  expectedTableCount?: number;
  fts5?: boolean;
  stats?: Record<string, number>;
}

export interface DoctorL3Usage {
  name: string;
  chars: number;
  limit: number;
  over: boolean;
}

export interface DoctorObsidian {
  configured: boolean;
  vaultPath: string;
  exists: boolean;
}

export interface DoctorFeishu {
  credsPresent: boolean;
  reachable: boolean | null; // null = 未探测（--no-llm 或无凭证）
  detail: string;
}

export interface DoctorReport {
  home: string;
  llm: { provider: string; model: string; baseUrl: string };
  noLlm: boolean;
  storage: DoctorStorage;
  llmProbe: LLMInfo | null;
  l3: DoctorL3Usage[];
  obsidian: DoctorObsidian;
  feishu: DoctorFeishu;
  overallOk: boolean;
}

// --------------------------------------------------------------------------
// summarize 综合结果（含 ref 校验与一次下钻演示，CLI/TUI 共用）
// --------------------------------------------------------------------------
export interface SummaryValidation {
  nLines: number;
  withRef: number;
  unresolved: string[];
}

export interface SummaryDrill {
  line: string;
  ref: string;
  chunk: ChunkRow | null;
}

export interface SummarizeOutcome {
  result: SummaryResult;
  markdown: string;
  validation: SummaryValidation;
  drill: SummaryDrill | null;
}

export class Engine {
  private llm: LLMClient | null = null;

  private constructor(
    readonly paths: MemoryPaths,
    readonly cfg: Config,
    private readonly con: DB,
    private readonly injectedLlm: LLMLike | null = null,
  ) {}

  // ---- 生命周期 ----

  /** 幂等初始化记忆库（建目录 + 写 config + 建 schema + 种 L3 文件）。 */
  static init(opts: EngineOptions = {}): InitReport {
    const paths = MemoryPaths.resolve(opts.home ?? undefined);
    return store.initMemory(paths);
  }

  /** 打开已初始化的库；未初始化抛 StoreError。 */
  static open(opts: EngineOptions = {}): Engine {
    const paths = MemoryPaths.resolve(opts.home ?? undefined);
    const con = store.openStore(paths);
    const cfg = Config.load(paths);
    return new Engine(paths, cfg, con, opts.llm ?? null);
  }

  /** 自检：配置 / 存储 / FTS5 / 云端 LLM / L3 用量。容忍未初始化，绝不抛。 */
  static async doctor(opts: EngineOptions & { noLlm?: boolean } = {}): Promise<DoctorReport> {
    const paths = MemoryPaths.resolve(opts.home ?? undefined);
    const cfg = Config.load(paths);
    const noLlm = opts.noLlm ?? false;
    let overallOk = true;

    // 存储
    const storage: DoctorStorage = { dbExists: fs.existsSync(paths.dbFile), opened: false };
    if (!storage.dbExists) {
      overallOk = false;
    } else {
      try {
        const con = store.openStore(paths);
        try {
          storage.opened = true;
          const tables = store.listTables(con);
          const missing = [...store.EXPECTED_TABLES].filter((t) => !tables.has(t)).sort();
          storage.missingTables = missing;
          storage.schemaComplete = missing.length === 0;
          storage.schemaVersion = store.getMeta(con, "schema_version");
          storage.expectedTableCount = store.EXPECTED_TABLES.size;
          storage.fts5 = store.fts5Available(con);
          storage.stats = store.stats(con);
          if (!storage.schemaComplete) overallOk = false;
        } finally {
          con.close();
        }
      } catch (e) {
        storage.openError = e instanceof Error ? e.message : String(e);
        overallOk = false;
      }
    }

    // 云端 LLM（--no-llm 跳过）
    let llmProbe: LLMInfo | null = null;
    if (!noLlm) {
      llmProbe = await probe(cfg);
      if (!llmProbe.keyPresent || !llmProbe.reachable) overallOk = false;
    }

    // L3 冻结顶层用量（仅在库存在时统计）
    const l3: DoctorL3Usage[] = [];
    if (storage.dbExists) {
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
        const over = chars > limit;
        if (over) overallOk = false;
        l3.push({ name, chars, limit, over });
      }
    }

    // Obsidian / 飞书（可选集成：仅报告状态，不影响 overallOk）
    const obsidian: DoctorObsidian = {
      configured: !!cfg.obsidian.vaultPath,
      vaultPath: cfg.obsidian.vaultPath,
      exists: !!cfg.obsidian.vaultPath && fs.existsSync(cfg.obsidian.vaultPath),
    };
    const feishuCredsPresent = !!(process.env[cfg.feishu.appIdEnv] && process.env[cfg.feishu.appSecretEnv]);
    let feishu: DoctorFeishu = {
      credsPresent: feishuCredsPresent,
      reachable: null,
      detail: feishuCredsPresent ? "已配置凭证（未探测）" : `未设置 ${cfg.feishu.appIdEnv} / ${cfg.feishu.appSecretEnv}`,
    };
    if (!noLlm && feishuCredsPresent) {
      const p = await probeFeishu(cfg.feishu);
      feishu = { credsPresent: p.credsPresent, reachable: p.reachable, detail: p.detail };
    }

    return {
      home: paths.home,
      llm: { provider: cfg.llm.provider, model: cfg.llm.model, baseUrl: cfg.llm.baseUrl },
      noLlm,
      storage,
      llmProbe,
      l3,
      obsidian,
      feishu,
      overallOk,
    };
  }

  // ---- 云端 LLM：优先注入实例，否则按 config 懒构建并缓存（缺密钥抛 ConfigError） ----
  llmClient(): LLMLike {
    if (this.injectedLlm != null) return this.injectedLlm;
    if (this.llm == null) this.llm = new LLMClient(this.cfg);
    return this.llm;
  }

  /** 读取 L3 冻结顶层（MEMORY.md + USER.md）作为会话级背景注入。 */
  loadL3(): string {
    const parts: string[] = [];
    for (const p of [this.paths.memoryMd, this.paths.userMd]) {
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

  // ---- 管线方法（结构化进出，不打印） ----

  /** 导入路径（文件/目录）。noLlm 时只建 L0；缺密钥时 llmClient() 抛 ConfigError。 */
  async ingest(
    inputs: string[],
    opts: { noLlm?: boolean; logger?: (line: string) => void } = {},
  ): Promise<IngestReport> {
    const llm: LLMLike | null = opts.noLlm ? null : this.llmClient();
    return ingestmod.ingestPaths(this.con, this.paths, this.cfg, llm, inputs, { logger: opts.logger });
  }

  /** 生成 L2 摘要 + Mermaid 画布，并附带 ref 校验与一次下钻演示。 */
  async summarize(
    docKey: string,
    opts: { noLlm?: boolean; style?: string | null; logger?: (line: string) => void } = {},
  ): Promise<SummarizeOutcome> {
    const llm: LLMLike | null = opts.noLlm ? null : this.llmClient();
    const result = await summ.summarizeDocument(this.con, this.paths, this.cfg, llm, docKey, {
      style: opts.style ?? null,
      logger: opts.logger,
    });
    const markdown = fs.readFileSync(result.scenarioPath, "utf-8");
    const [nLines, withRef, unresolved] = summ.validate(this.con, markdown);
    let drill: SummaryDrill | null = null;
    for (const [line, refs] of summ.iterRefLines(markdown)) {
      if (refs.length === 0) continue;
      drill = { line, ref: refs[0], chunk: store.drillDown(this.con, refs[0]) };
      break;
    }
    return { result, markdown, validation: { nLines, withRef, unresolved }, drill };
  }

  /** FTS5 关键词召回（BM25），含跨文档冲突标注。 */
  recall(query: string, opts: { k?: number } = {}): RecallResult {
    return rec.recall(this.con, this.cfg, query, { k: opts.k });
  }

  /** 召回片段 + L3 背景 + LLM 作答（答案要求带 [ref:atom_id]）。缺密钥抛 ConfigError。 */
  async ask(query: string, opts: { k?: number } = {}): Promise<AskResult> {
    const llm = this.llmClient();
    return rec.answer(this.con, this.cfg, llm, query, { l3Text: this.loadL3(), k: opts.k });
  }

  /** ref（atom_id / chunk_id / source_ref）→ L0 原文 chunk。 */
  drillDown(ref: string): ChunkRow | null {
    return store.drillDown(this.con, ref);
  }

  /** 跨文档行动项清单，可按状态 / 负责人过滤。 */
  actionItems(opts: { status?: string; owner?: string } = {}): ActionItemRow[] {
    return store.listActionItems(this.con, opts);
  }

  /** 各表行数统计（Dashboard 用）。 */
  stats(): Record<string, number> {
    return store.stats(this.con);
  }

  /** 当前是否已配置云端 LLM 密钥（不触发网络）。 */
  hasCredential(): boolean {
    return this.cfg.resolveCredential() != null;
  }

  /** 底层连接（供 adapters 等高级用法；普通流程请用上面的方法）。 */
  get db(): DB {
    return this.con;
  }

  /** 关闭底层 SQLite 连接。 */
  close(): void {
    this.con.close();
  }
}
