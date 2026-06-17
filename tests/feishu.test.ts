/** 飞书适配器：markdown↔blocks 映射、导入/导出编排、单一 owner。注入假客户端，不出网。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as feishu from "../src/adapters/feishu/index.js";
import type { FeishuBlock, FeishuClient } from "../src/adapters/feishu/index.js";
import { Engine } from "../src/engine.js";
import type { CompleteOptions, LLMLike } from "../src/llm.js";
import * as store from "../src/store.js";

class FakeLLM implements LLMLike {
  async complete(prompt: string, _opts?: CompleteOptions): Promise<string> {
    if (prompt.includes("文档片段")) {
      const chunk = prompt.split("<<<")[1] ?? "";
      const out: string[] = [];
      if (chunk.includes("Kong")) out.push('{"type":"decision","content":"API 网关选型为 Kong","salience":0.9,"owner":null,"due":null}');
      if (chunk.includes("周五")) out.push('{"type":"decision","content":"周会时间改到周五下午","salience":0.7,"owner":null,"due":null}');
      if (chunk.includes("Redis")) out.push('{"type":"decision","content":"缓存选型为 Redis","salience":0.8,"owner":null,"due":null}');
      return "[" + out.join(",") + "]";
    }
    return "确定性回退";
  }
}

/** 内存假客户端：记录建文档 / 追加块 / 清空，并按 seed 返回 raw_content。 */
class FakeFeishuClient implements FeishuClient {
  raw = new Map<string, string>();
  created: Array<{ id: string; title: string }> = [];
  blocks = new Map<string, FeishuBlock[]>();
  cleared: string[] = [];
  private seq = 0;
  constructor(seed: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(seed)) this.raw.set(k, v);
  }
  async getRawContent(id: string): Promise<string> {
    return this.raw.get(id) ?? "";
  }
  async createDocument(title: string): Promise<string> {
    const id = `newdoc_${++this.seq}`;
    this.created.push({ id, title });
    this.blocks.set(id, []);
    return id;
  }
  async clearDocument(id: string): Promise<void> {
    this.cleared.push(id);
    this.blocks.set(id, []);
  }
  async appendBlocks(id: string, children: FeishuBlock[]): Promise<void> {
    this.blocks.set(id, (this.blocks.get(id) ?? []).concat(children));
  }
}

let tmp: string;
let home: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-feishu-"));
  home = path.join(tmp, ".docmem");
  Engine.init({ home });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("markdownToBlocks", () => {
  it("标题/列表/段落/代码映射到正确 block_type", () => {
    const blocks = feishu.markdownToBlocks("# 标题\n\n- 一项\n\n普通段落\n\n```\ncode line\n```\n");
    const types = blocks.map((b) => (b as { block_type: number }).block_type);
    expect(types).toEqual([3, 12, 2, 14]); // heading1, bullet, text, code
  });
});

describe("import / export", () => {
  it("导入飞书文档→ingest→sync_map；导出本地摘要(单一 owner 跳过飞书来源)", async () => {
    const client = new FakeFeishuClient({ docFS: "# 飞书周报\n\n缓存选型 Redis 已经确定。\n" });
    const eng = Engine.open({ home, llm: new FakeLLM() });
    try {
      // 本地文档（docmem 拥有）：ingest + summarize
      const localPath = path.join(tmp, "local.md");
      fs.writeFileSync(localPath, "# 本地周报\n\n网关选型 Kong。周会改到周五。\n", "utf-8");
      await eng.ingest([localPath]);
      await eng.summarize(localPath);

      // 导入飞书文档
      const imp = await feishu.importFeishu(eng, client, { documentIds: ["docFS"], noLlm: false });
      expect(imp.files).toHaveLength(1);
      expect(imp.report.docs[0].nAtoms).toBeGreaterThan(0);
      const sm = store.getSyncMap(eng.db, "feishu", "import", "docFS");
      expect(sm?.doc_id).toBe(imp.report.docs[0].docId);
      const fdocId = imp.report.docs[0].docId;
      await eng.summarize(fdocId); // 给飞书来源文档也生成摘要，验证导出仍跳过它

      // 导出：只导出本地文档，飞书来源被跳过（单一 owner）
      const res = await feishu.exportFeishu(eng, client);
      expect(res.exported).toHaveLength(1);
      expect(res.exported[0].created).toBe(true);
      expect(res.skipped).toContain(fdocId);
      const newId = res.exported[0].documentId;
      expect((client.blocks.get(newId) ?? []).length).toBeGreaterThan(0);

      // 再次导出：复用同一文档（清空后覆盖，created=false）
      const res2 = await feishu.exportFeishu(eng, client);
      expect(res2.exported[0].created).toBe(false);
      expect(res2.exported[0].documentId).toBe(newId);
      expect(client.cleared).toContain(newId);
    } finally {
      eng.close();
    }
  });
});
