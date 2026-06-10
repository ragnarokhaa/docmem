/** 云端 LLM 客户端：原生 fetch 调 Anthropic Messages API（AICodeMirror 兼容）。
 *
 * 轻量化决定：去掉 anthropic SDK，直接 POST {base_url}/v1/messages，零依赖。
 * 密钥只从环境变量读取，按变量名选择鉴权头（x-api-key 或 Bearer）。
 */

import type { Config, Credential } from "./config.js";
import { LLMError } from "./errors.js";

export interface CompleteOptions {
  system?: string;
  maxTokens?: number;
  temperature?: number;
  /** 给定时作为 assistant 预填消息强制续写，返回值把 prefill 拼回开头。 */
  prefill?: string;
}

/** 管线对 LLM 的最小依赖；测试可用假实现替换。 */
export interface LLMLike {
  complete(prompt: string, opts?: CompleteOptions): Promise<string>;
}

interface MessagesResponse {
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  error?: { type?: string; message?: string };
}

function headers(cred: Credential): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (cred.scheme === "auth_token") h["authorization"] = `Bearer ${cred.value}`;
  else h["x-api-key"] = cred.value;
  return h;
}

function extractText(msg: MessagesResponse): string {
  return (msg.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

async function callMessages(
  baseUrl: string,
  cred: Credential,
  timeoutSec: number,
  body: Record<string, unknown>,
): Promise<MessagesResponse> {
  const url = baseUrl.replace(/\/+$/, "") + "/v1/messages";
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: headers(cred),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutSec * 1000),
    });
  } catch (e) {
    throw new LLMError(`LLM 请求失败：${e instanceof Error ? e.message : e}`);
  }
  let data: MessagesResponse;
  try {
    data = (await resp.json()) as MessagesResponse;
  } catch {
    throw new LLMError(`LLM 响应不是 JSON（HTTP ${resp.status}）`);
  }
  if (!resp.ok) {
    const msg = data.error?.message ?? JSON.stringify(data).slice(0, 200);
    throw new LLMError(`LLM 调用失败（HTTP ${resp.status}）：${msg}`);
  }
  return data;
}

/** 对 Messages API 的轻封装，供管线（抽取/摘要/问答）调用。 */
export class LLMClient implements LLMLike {
  readonly model: string;
  private readonly cred: Credential;

  constructor(private readonly config: Config) {
    this.cred = config.requireCredential(); // 缺密钥即抛 ConfigError
    this.model = config.llm.model;
  }

  async complete(prompt: string, opts: CompleteOptions = {}): Promise<string> {
    const messages: Array<{ role: string; content: string }> = [{ role: "user", content: prompt }];
    if (opts.prefill) messages.push({ role: "assistant", content: opts.prefill });
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: opts.maxTokens ?? this.config.llm.maxTokens,
      messages,
    };
    if (opts.system) body.system = opts.system;
    if (opts.temperature != null) body.temperature = opts.temperature;
    const data = await callMessages(this.config.llm.baseUrl, this.cred, this.config.llm.timeout, body);
    const text = extractText(data);
    return opts.prefill ? opts.prefill + text : text;
  }
}

export interface LLMInfo {
  provider: string;
  baseUrl: string;
  model: string;
  keyPresent: boolean;
  keySource: string | null; // 命中的环境变量名（绝不含密钥值）
  keyScheme: string | null;
  reachable: boolean;
  modelServed: string | null;
  detail: string;
}

/** 探测云端 LLM 连通性与模型；任何失败都收进 LLMInfo，不抛异常。 */
export async function probe(config: Config): Promise<LLMInfo> {
  const { llm } = config;
  const cred = config.resolveCredential();
  if (cred == null) {
    return {
      provider: llm.provider,
      baseUrl: llm.baseUrl,
      model: llm.model,
      keyPresent: false,
      keySource: null,
      keyScheme: null,
      reachable: false,
      modelServed: null,
      detail: "未设置密钥环境变量：" + config.apiKeyEnvCandidates().join(" / "),
    };
  }
  try {
    const data = await callMessages(llm.baseUrl, cred, llm.timeout, {
      model: llm.model,
      max_tokens: 8,
      messages: [{ role: "user", content: "ping" }],
    });
    return {
      provider: llm.provider,
      baseUrl: llm.baseUrl,
      model: llm.model,
      keyPresent: true,
      keySource: cred.sourceEnv,
      keyScheme: cred.scheme,
      reachable: true,
      modelServed: data.model ?? null,
      detail: extractText(data).trim().slice(0, 80) || "(连通，空文本响应)",
    };
  } catch (e) {
    return {
      provider: llm.provider,
      baseUrl: llm.baseUrl,
      model: llm.model,
      keyPresent: true,
      keySource: cred.sourceEnv,
      keyScheme: cred.scheme,
      reachable: false,
      modelServed: null,
      detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    };
  }
}
