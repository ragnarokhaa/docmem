/** 配置加载。config.yaml 提供旋钮，密钥永远只从环境变量读取。
 * 加载顺序：内置默认 → 记忆库内 config.yaml 深度覆盖。
 */

import * as fs from "node:fs";
import YAML from "yaml";

import { ConfigError } from "./errors.js";
import type { MemoryPaths } from "./paths.js";

/** `docmem init` 会把这份默认配置原样写入 <记忆库>/config.yaml（保留注释）。 */
export const DEFAULT_CONFIG_YAML = `# docmem 默认配置。
# \`docmem init\` 会把本文件原样拷贝到 <记忆库>/config.yaml，可手改。
# ⚠ 密钥不在此处：只从环境变量 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN 读取。

llm:
  provider: anthropic                                   # Anthropic Messages API 兼容
  base_url: https://api.aicodemirror.com/api/claudecode # AICodeMirror（Claude Code 镜像）
  model: claude-sonnet-4-6                              # 填 mirror 支持的 Claude 模型 ID；docmem doctor 可探测
  api_key_env: ANTHROPIC_API_KEY                        # 亦回退 ANTHROPIC_AUTH_TOKEN
  max_tokens: 4096                                      # 单次生成上限
  timeout: 60                                           # 请求超时（秒）

recall:
  max_results: 5                # FTS5 关键词召回（BM25 排序）

ingest:
  chunk:
    mode: structure             # structure（按标题/小节）回退到带重叠的 token 窗口
    max_tokens: 800
    overlap: 100
  bm25_language: zh             # zh(Intl.Segmenter 分词) | en

governance:
  dedup_jaccard: 0.90           # 词集 Jaccard ≥ 此值判重复、跳过
  conflict_jaccard_low: 0.45    # 冲突检测「同主题」下界（达到且否定极性/星期不一致 → 标矛盾）
  conflict_detection: true
  security_scan: true           # 注入 / 外泄 / 隐形 Unicode 扫描

profile:
  memory_char_limit: 2200       # MEMORY.md 字符硬上限
  user_char_limit: 1375         # USER.md 字符硬上限

obsidian:
  vault_path: ""                # Obsidian Vault 根目录；留空表示未启用
  output_folder: docmem         # 写回 Vault 的子目录（摘要/画布/原文镜像）
  exclude:                      # 额外排除目录（.obsidian/.trash 默认已跳过）
    - Templates
  mirror_refs: true             # 镜像被引用的 L0 chunk 进 Vault，使 [[wikilink]] 可解析
  link_style: wikilink          # wikilink：[ref:] → [[chunk]]；plain：保留 [ref:]

feishu:
  app_id_env: FEISHU_APP_ID      # 应用凭证只从环境变量读取（不写入仓库/配置/日志）
  app_secret_env: FEISHU_APP_SECRET
  base_url: https://open.feishu.cn
  import:
    document_ids: []             # 要导入的飞书 docx document_id 列表
  export:
    folder_token: ""             # 导出新建文档所在文件夹 token（留空=我的空间根目录）
  sync:
    interval_minutes: 0          # >0 时 TUI 运行期间按分钟定时导入飞书文档（0=关闭）

service:
  watch:
    enabled: false               # TUI 运行时自动监听 Obsidian Vault 变更并 ingest
    debounce_ms: 1500
`;

const FALLBACK_KEY_ENVS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export interface Credential {
  value: string;
  /** api_key → x-api-key 头；auth_token → Authorization: Bearer。 */
  scheme: "api_key" | "auth_token";
  sourceEnv: string;
}

export interface LLMConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  maxTokens: number;
  timeout: number;
}

export interface RecallConfig {
  maxResults: number;
}

export interface ChunkConfig {
  mode: string;
  maxTokens: number;
  overlap: number;
}

export interface IngestConfig {
  chunk: ChunkConfig;
  bm25Language: string;
}

export interface GovernanceConfig {
  dedupJaccard: number;
  conflictJaccardLow: number;
  conflictDetection: boolean;
  securityScan: boolean;
}

export interface ProfileConfig {
  memoryCharLimit: number;
  userCharLimit: number;
}

export interface ObsidianConfig {
  vaultPath: string;
  outputFolder: string;
  exclude: string[];
  mirrorRefs: boolean;
  linkStyle: string; // wikilink | plain
}

export interface FeishuConfig {
  appIdEnv: string;
  appSecretEnv: string;
  baseUrl: string;
  importDocumentIds: string[];
  exportFolderToken: string;
  syncIntervalMinutes: number;
}

export interface ServiceConfig {
  watchEnabled: boolean;
  watchDebounceMs: number;
}

type Dict = Record<string, unknown>;

function deepMerge(base: Dict, override: Dict): Dict {
  const out: Dict = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    const cur = out[k];
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)) {
      out[k] = deepMerge(cur as Dict, v as Dict);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sec(d: Dict, key: string): Dict {
  const v = d[key];
  return v && typeof v === "object" ? (v as Dict) : {};
}
const str = (d: Dict, k: string, dflt: string) => (d[k] == null ? dflt : String(d[k]));
const num = (d: Dict, k: string, dflt: number) => (d[k] == null || Number.isNaN(Number(d[k])) ? dflt : Number(d[k]));
const bool = (d: Dict, k: string, dflt: boolean) => (d[k] == null ? dflt : Boolean(d[k]));

export function defaultConfigDict(): Dict {
  const data = YAML.parse(DEFAULT_CONFIG_YAML);
  if (!data || typeof data !== "object") throw new ConfigError("默认配置解析结果不是映射");
  return data as Dict;
}

export class Config {
  constructor(
    readonly llm: LLMConfig,
    readonly recall: RecallConfig,
    readonly ingest: IngestConfig,
    readonly governance: GovernanceConfig,
    readonly profile: ProfileConfig,
    readonly obsidian: ObsidianConfig,
    readonly feishu: FeishuConfig,
    readonly service: ServiceConfig,
  ) {}

  static fromDict(d: Dict): Config {
    const llm = sec(d, "llm");
    const recall = sec(d, "recall");
    const ingest = sec(d, "ingest");
    const chunk = sec(ingest, "chunk");
    const gov = sec(d, "governance");
    const prof = sec(d, "profile");
    const obs = sec(d, "obsidian");
    const fs_ = sec(d, "feishu");
    const fsImport = sec(fs_, "import");
    const fsExport = sec(fs_, "export");
    const fsSync = sec(fs_, "sync");
    const svc = sec(d, "service");
    const svcWatch = sec(svc, "watch");
    return new Config(
      {
        provider: str(llm, "provider", "anthropic"),
        baseUrl: str(llm, "base_url", "https://api.aicodemirror.com/api/claudecode"),
        model: str(llm, "model", "claude-sonnet-4-6"),
        apiKeyEnv: str(llm, "api_key_env", "ANTHROPIC_API_KEY"),
        maxTokens: num(llm, "max_tokens", 4096),
        timeout: num(llm, "timeout", 60),
      },
      { maxResults: num(recall, "max_results", 5) },
      {
        chunk: {
          mode: str(chunk, "mode", "structure"),
          maxTokens: num(chunk, "max_tokens", 800),
          overlap: num(chunk, "overlap", 100),
        },
        bm25Language: str(ingest, "bm25_language", "zh"),
      },
      {
        dedupJaccard: num(gov, "dedup_jaccard", 0.9),
        conflictJaccardLow: num(gov, "conflict_jaccard_low", 0.45),
        conflictDetection: bool(gov, "conflict_detection", true),
        securityScan: bool(gov, "security_scan", true),
      },
      {
        memoryCharLimit: num(prof, "memory_char_limit", 2200),
        userCharLimit: num(prof, "user_char_limit", 1375),
      },
      {
        vaultPath: str(obs, "vault_path", ""),
        outputFolder: str(obs, "output_folder", "docmem"),
        exclude: Array.isArray(obs["exclude"]) ? (obs["exclude"] as unknown[]).map(String) : [],
        mirrorRefs: bool(obs, "mirror_refs", true),
        linkStyle: str(obs, "link_style", "wikilink"),
      },
      {
        appIdEnv: str(fs_, "app_id_env", "FEISHU_APP_ID"),
        appSecretEnv: str(fs_, "app_secret_env", "FEISHU_APP_SECRET"),
        baseUrl: str(fs_, "base_url", "https://open.feishu.cn"),
        importDocumentIds: Array.isArray(fsImport["document_ids"]) ? (fsImport["document_ids"] as unknown[]).map(String) : [],
        exportFolderToken: str(fsExport, "folder_token", ""),
        syncIntervalMinutes: num(fsSync, "interval_minutes", 0),
      },
      {
        watchEnabled: bool(svcWatch, "enabled", false),
        watchDebounceMs: num(svcWatch, "debounce_ms", 1500),
      },
    );
  }

  static default(): Config {
    return Config.fromDict(defaultConfigDict());
  }

  /** 内置默认 ← 记忆库内 config.yaml 深度覆盖。文件不存在则取默认。 */
  static load(paths: MemoryPaths): Config {
    let data = defaultConfigDict();
    if (fs.existsSync(paths.configFile)) {
      let user: unknown;
      try {
        user = YAML.parse(fs.readFileSync(paths.configFile, "utf-8"));
      } catch (e) {
        throw new ConfigError(`无法解析 ${paths.configFile}: ${e}`);
      }
      if (user != null) {
        if (typeof user !== "object" || Array.isArray(user)) {
          throw new ConfigError(`${paths.configFile} 顶层必须是映射`);
        }
        data = deepMerge(data, user as Dict);
      }
    }
    return Config.fromDict(data);
  }

  /** 按优先级去重后的候选密钥环境变量名。 */
  apiKeyEnvCandidates(): string[] {
    const names = [this.llm.apiKeyEnv, ...FALLBACK_KEY_ENVS].filter(Boolean);
    return [...new Set(names)];
  }

  /** 从环境变量解析云端凭据；找不到返回 null。 */
  resolveCredential(): Credential | null {
    for (const name of this.apiKeyEnvCandidates()) {
      const val = process.env[name];
      if (val) {
        return {
          value: val.trim(),
          scheme: name.toUpperCase().endsWith("AUTH_TOKEN") ? "auth_token" : "api_key",
          sourceEnv: name,
        };
      }
    }
    return null;
  }

  requireCredential(): Credential {
    const cred = this.resolveCredential();
    if (!cred) {
      throw new ConfigError(`未找到云端 LLM 密钥，请设置环境变量：${this.apiKeyEnvCandidates().join(" / ")}`);
    }
    return cred;
  }
}
