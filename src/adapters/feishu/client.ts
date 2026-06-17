/** 飞书开放平台客户端：原生 fetch，零额外依赖。
 *
 * 鉴权：POST /open-apis/auth/v3/tenant_access_token/internal/（app_id+app_secret），
 *       token 内存缓存并按 expire 自动刷新。
 * 导入：GET  /open-apis/docx/v1/documents/{id}/raw_content（纯文本，足够喂给 ingest）。
 * 导出：POST /open-apis/docx/v1/documents（建文档）→ POST .../blocks/{block_id}/children（写块）。
 *
 * 客户端抽象成接口，便于注入假实现做离线测试。
 */

import type { FeishuBlock } from "./blockmap.js";
import { FeishuError } from "../../errors.js";

const RATE_LIMIT_CODES = new Set([99991400, 99991661]); // 频率限制 / 请求过于频繁

function feishuErr(msg: string, retriable = false): FeishuError {
  const e = new FeishuError(msg) as FeishuError & { retriable?: boolean };
  e.retriable = retriable;
  return e;
}

function isRetriableFeishu(e: unknown): boolean {
  return e instanceof FeishuError && (e as FeishuError & { retriable?: boolean }).retriable === true;
}

/** 通用指数退避重试：isRetriable 命中且仍有次数才重试。纯函数，便于测试。 */
export async function retryAsync<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseDelayMs?: number;
    isRetriable?: (e: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  const base = opts.baseDelayMs ?? 500;
  const isRetriable = opts.isRetriable ?? (() => false);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      attempt++;
      if (attempt > retries || !isRetriable(e)) throw e;
      await sleep(base * 2 ** (attempt - 1));
    }
  }
}

export interface FeishuClient {
  /** 取文档纯文本（用于导入 ingest）。 */
  getRawContent(documentId: string): Promise<string>;
  /** 新建文档，返回 document_id。 */
  createDocument(title: string, folderToken?: string): Promise<string>;
  /** 清空文档所有顶层子块（覆盖式导出，保证幂等）。 */
  clearDocument(documentId: string): Promise<void>;
  /** 向文档末尾追加块。 */
  appendBlocks(documentId: string, children: FeishuBlock[]): Promise<void>;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  baseUrl?: string;
}

interface ApiEnvelope<T> {
  code?: number;
  msg?: string;
  data?: T;
  tenant_access_token?: string;
  expire?: number;
}

export class HttpFeishuClient implements FeishuClient {
  private token: string | null = null;
  private tokenExp = 0;
  private readonly retries: number;
  private readonly baseDelayMs: number;
  private readonly sleep?: (ms: number) => Promise<void>;

  constructor(
    private readonly cred: FeishuCredentials,
    opts: { retries?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.retries = opts.retries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 400;
    this.sleep = opts.sleep;
  }

  private base(): string {
    return (this.cred.baseUrl || "https://open.feishu.cn").replace(/\/+$/, "");
  }

  private async getToken(): Promise<string> {
    const nowS = Date.now() / 1000;
    if (this.token && nowS < this.tokenExp - 60) return this.token;
    let resp: Response;
    try {
      resp = await fetch(this.base() + "/open-apis/auth/v3/tenant_access_token/internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: this.cred.appId, app_secret: this.cred.appSecret }),
      });
    } catch (e) {
      throw feishuErr(`鉴权请求失败：${e instanceof Error ? e.message : e}`, true);
    }
    const data = (await resp.json()) as ApiEnvelope<unknown>;
    if (!resp.ok || (data.code && data.code !== 0) || !data.tenant_access_token) {
      throw feishuErr(`获取 tenant_access_token 失败：${data.msg ?? `HTTP ${resp.status}`}`, resp.status >= 500);
    }
    this.token = data.tenant_access_token;
    this.tokenExp = nowS + (data.expire ?? 7200);
    return this.token;
  }

  private async api<T>(pathAndQuery: string, init: RequestInit): Promise<ApiEnvelope<T>> {
    return retryAsync(
      async () => {
        const token = await this.getToken();
        let resp: Response;
        try {
          resp = await fetch(this.base() + pathAndQuery, {
            ...init,
            headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
          });
        } catch (e) {
          throw feishuErr(`飞书请求失败（${pathAndQuery}）：${e instanceof Error ? e.message : e}`, true);
        }
        const data = (await resp.json()) as ApiEnvelope<T>;
        if (!resp.ok || (data.code && data.code !== 0)) {
          const retriable = resp.status === 429 || resp.status >= 500 || RATE_LIMIT_CODES.has(data.code ?? -1);
          throw feishuErr(`飞书 API 失败（${pathAndQuery}）：${data.msg ?? `HTTP ${resp.status}`}`, retriable);
        }
        return data;
      },
      { retries: this.retries, baseDelayMs: this.baseDelayMs, isRetriable: isRetriableFeishu, sleep: this.sleep },
    );
  }

  /** 仅验证可获取 tenant_access_token（doctor 连通性体检用）。 */
  async ping(): Promise<void> {
    await this.getToken();
  }

  async getRawContent(documentId: string): Promise<string> {
    const d = await this.api<{ content?: string }>(
      `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content?lang=0`,
      { method: "GET" },
    );
    return d.data?.content ?? "";
  }

  async createDocument(title: string, folderToken?: string): Promise<string> {
    const body: Record<string, unknown> = { title };
    if (folderToken) body.folder_token = folderToken;
    const d = await this.api<{ document?: { document_id?: string } }>("/open-apis/docx/v1/documents", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const id = d.data?.document?.document_id;
    if (!id) throw new FeishuError("创建文档未返回 document_id");
    return id;
  }

  async clearDocument(documentId: string): Promise<void> {
    const d = await this.api<{ items?: Array<{ parent_id?: string }> }>(
      `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks?page_size=500&document_revision_id=-1`,
      { method: "GET" },
    );
    const childCount = (d.data?.items ?? []).filter((b) => b.parent_id === documentId).length;
    if (childCount === 0) return;
    await this.api(
      `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children/batch_delete?document_revision_id=-1`,
      { method: "DELETE", body: JSON.stringify({ start_index: 0, end_index: childCount }) },
    );
  }

  async appendBlocks(documentId: string, children: FeishuBlock[]): Promise<void> {
    let index = 0;
    for (let i = 0; i < children.length; i += 50) {
      const batch = children.slice(i, i + 50);
      await this.api(
        `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children?document_revision_id=-1`,
        { method: "POST", body: JSON.stringify({ index, children: batch }) },
      );
      index += batch.length;
    }
  }
}

/** 从配置 + 环境变量构造一个 HTTP 客户端；缺凭证抛 FeishuError。 */
export function clientFromEnv(cfg: { appIdEnv: string; appSecretEnv: string; baseUrl: string }): HttpFeishuClient {
  const appId = process.env[cfg.appIdEnv];
  const appSecret = process.env[cfg.appSecretEnv];
  if (!appId || !appSecret) {
    throw new FeishuError(`未配置飞书应用凭证：请设置环境变量 ${cfg.appIdEnv} 和 ${cfg.appSecretEnv}`);
  }
  return new HttpFeishuClient({ appId, appSecret, baseUrl: cfg.baseUrl });
}
