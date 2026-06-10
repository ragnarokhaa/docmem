/** 配置加载。config.yaml 提供旋钮，密钥永远只从环境变量读取。
 * 加载顺序：内置默认 → 记忆库内 config.yaml 深度覆盖。
 *
 * 与 Python 版差异（轻量化）：去掉 embedding / offload / privacy 段——
 * 召回只走 FTS5 关键词，治理相似度由向量余弦改为词集 Jaccard。
 */

import * as fs from "node:fs";
import YAML from "yaml";

import { ConfigError } from "./errors.js";
import type { MemoryPaths } from "./paths.js";

/** `docmem init` 会把这份默认配置原样写入 <记忆库>/config.yaml（保留注释）。 */
export const DEFAULT_CONFIG_YAML = `# docmem 默认配置（TypeScript 轻量版）。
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
  ) {}

  static fromDict(d: Dict): Config {
    const llm = sec(d, "llm");
    const recall = sec(d, "recall");
    const ingest = sec(d, "ingest");
    const chunk = sec(ingest, "chunk");
    const gov = sec(d, "governance");
    const prof = sec(d, "profile");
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
