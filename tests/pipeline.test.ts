/** 端到端：ingest → summarize → recall → ask（mock LLM，不出网）。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Config } from "../src/config.js";
import { ingestFile, ingestPaths, makeDocId } from "../src/ingest.js";
import type { CompleteOptions, LLMLike } from "../src/llm.js";
import { MemoryPaths } from "../src/paths.js";
import { answer, recall } from "../src/recall.js";
import * as store from "../src/store.js";
import { iterRefLines, summarizeDocument, validate } from "../src/summarize.js";

let tmp: string;
let paths: MemoryPaths;
const cfg = Config.default();

const DOC = `# 三月项目周报

## 决策
本周确定 API 网关选型为 Kong。周会时间改到周五下午。

## 行动项
张三负责完成数据库迁移，截止 3 月 20 日。
`;

/** 假 LLM：抽取请求返回固定原子数组；问答请求返回带 ref 的回答。 */
class FakeLLM implements LLMLike {
  calls: string[] = [];

  async complete(prompt: string, _opts?: CompleteOptions): Promise<string> {
    this.calls.push(prompt);
    if (prompt.includes("文档片段")) {
      // 按 <<< >>> 内的 chunk 原文决定返回哪些原子
      const chunk = prompt.split("<<<")[1] ?? "";
      const out: string[] = [];
      if (chunk.includes("Kong")) {
        out.push('{"type":"decision","content":"API 网关选型为 Kong","salience":0.9,"owner":null,"due":null}');
      }
      if (chunk.includes("周五")) {
        out.push('{"type":"decision","content":"周会时间改到周五下午","salience":0.7,"owner":null,"due":null}');
      }
      if (chunk.includes("张三")) {
        out.push('{"type":"action_item","content":"张三完成数据库迁移","salience":0.8,"owner":"张三","due":"3月20日"}');
      }
      return "```json\n[" + out.join(",") + "]\n```"; // 围栏包裹，顺带测 jsonutil 宽进
    }
    return "周会改到了周五下午 [ref:placeholder]";
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-e2e-"));
  paths = new MemoryPaths(path.join(tmp, ".docmem"));
  store.initMemory(paths);
  fs.writeFileSync(path.join(tmp, "report.md"), DOC, "utf-8");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("ingest", () => {
  it("解析→切分→抽取→治理→入库，atom 可下钻回 L0", async () => {
    const con = store.openStore(paths);
    try {
      const docPath = path.join(tmp, "report.md");
      const rep = await ingestFile(con, paths, cfg, new FakeLLM(), docPath);
      expect(rep.status).toBe("ingested");
      expect(rep.nChunks).toBeGreaterThan(0);
      expect(rep.nAtoms).toBeGreaterThan(0);

      // 不变量：每条 atom 的 source_ref 可解析回 L0 chunk
      for (const a of store.listAtoms(con, { docId: rep.docId })) {
        const ch = store.drillDown(con, a.source_ref);
        expect(ch).not.toBeNull();
        expect(DOC).toContain(ch!.text.split("\n")[0]);
      }
      // refs/ 下有原文卸载
      expect(fs.existsSync(paths.refsDocDir(rep.docId))) .toBe(true);
    } finally {
      con.close();
    }
  });

  it("幂等：未变更跳过；变更后重导", async () => {
    const con = store.openStore(paths);
    try {
      const docPath = path.join(tmp, "report.md");
      const llm = new FakeLLM();
      const r1 = await ingestFile(con, paths, cfg, llm, docPath);
      expect(r1.status).toBe("ingested");
      const r2 = await ingestFile(con, paths, cfg, llm, docPath);
      expect(r2.status).toBe("skipped");
      fs.appendFileSync(docPath, "\n新增一行。\n");
      const r3 = await ingestFile(con, paths, cfg, llm, docPath);
      expect(r3.status).toBe("reingested");
    } finally {
      con.close();
    }
  });

  it("重导失败回滚后，旧版 refs（源副本 + chunk 文件）原样保留", async () => {
    const con = store.openStore(paths);
    try {
      const docPath = path.join(tmp, "report.md");
      const r1 = await ingestFile(con, paths, cfg, null, docPath);
      expect(r1.status).toBe("ingested");
      const refDir = paths.refsDocDir(r1.docId);
      const oldFiles = fs.readdirSync(refDir).sort();
      expect(oldFiles.length).toBeGreaterThan(0);
      const oldChunkText = (store.listChunks(con, r1.docId)[0] ?? { text: "" }).text;

      // 改成空白内容 → parseFile 抛「解析得到空文本」→ 事务回滚
      fs.writeFileSync(docPath, "   \n  \n", "utf-8");
      const r2 = await ingestFile(con, paths, cfg, null, docPath);
      expect(r2.status).toBe("error");

      // DB 回滚成功：旧 chunks 仍在
      expect(store.listChunks(con, r1.docId)[0]?.text).toBe(oldChunkText);
      // refs 目录不能被半途删除（曾经的 bug：回滚后源副本与 chunk 文件永久丢失）
      expect(fs.existsSync(refDir)).toBe(true);
      expect(fs.readdirSync(refDir).sort()).toEqual(oldFiles);
      // 暂存目录不残留
      expect(fs.existsSync(refDir + ".staging")).toBe(false);
    } finally {
      con.close();
    }
  });

  it("--no-llm（llm=null）只建 L0", async () => {
    const con = store.openStore(paths);
    try {
      const rep = await ingestFile(con, paths, cfg, null, path.join(tmp, "report.md"));
      expect(rep.status).toBe("ingested");
      expect(rep.nChunks).toBeGreaterThan(0);
      expect(rep.nAtoms).toBe(0);
    } finally {
      con.close();
    }
  });
});

describe("summarize", () => {
  it("确定性回退（llm=null）：每条 bullet 都带可解析 ref", async () => {
    const con = store.openStore(paths);
    try {
      const docPath = path.join(tmp, "report.md");
      await ingestFile(con, paths, cfg, new FakeLLM(), docPath);
      const res = await summarizeDocument(con, paths, cfg, null, makeDocId(docPath));
      expect(res.usedFallback).toBe(true);
      const md = fs.readFileSync(res.scenarioPath, "utf-8");
      const [nLines, withRef, unresolved] = validate(con, md);
      expect(nLines).toBeGreaterThan(0);
      expect(withRef).toBe(nLines);
      expect(unresolved).toHaveLength(0);
      expect(fs.existsSync(res.canvasPath)).toBe(true);
      expect(fs.readFileSync(res.canvasPath, "utf-8")).toContain("graph TD");
    } finally {
      con.close();
    }
  });

  it("LLM 给非法 ref 时兜底挂 source_ref", async () => {
    const con = store.openStore(paths);
    try {
      const docPath = path.join(tmp, "report.md");
      await ingestFile(con, paths, cfg, new FakeLLM(), docPath);
      const badRefLLM: LLMLike = {
        complete: async () => '{"tldr":[{"text":"API 网关选型为 Kong","refs":["编造的id"]}]}',
      };
      const res = await summarizeDocument(con, paths, cfg, badRefLLM, makeDocId(docPath));
      expect(res.usedFallback).toBe(false);
      const md = fs.readFileSync(res.scenarioPath, "utf-8");
      const lines = iterRefLines(md);
      expect(lines.length).toBeGreaterThan(0);
      for (const [, refs] of lines) {
        expect(refs.length).toBeGreaterThan(0);
        for (const r of refs) expect(store.drillDown(con, r)).not.toBeNull();
      }
    } finally {
      con.close();
    }
  });
});

describe("recall / ask", () => {
  it("FTS5 关键词召回命中并按相关性排序", async () => {
    const con = store.openStore(paths);
    try {
      await ingestPaths(con, paths, cfg, new FakeLLM(), [path.join(tmp, "report.md")]);
      const r = recall(con, cfg, "周会改到周几");
      expect(r.strategyUsed).toBe("keyword");
      expect(r.hits.length).toBeGreaterThan(0);
      expect(r.hits[0].atom.content).toContain("周五");
    } finally {
      con.close();
    }
  });

  it("ask：上下文带 atom_id，答案来自 LLM", async () => {
    const con = store.openStore(paths);
    try {
      const llm = new FakeLLM();
      await ingestPaths(con, paths, cfg, llm, [path.join(tmp, "report.md")]);
      const res = await answer(con, cfg, llm, "周会什么时候开", { l3Text: "## MEMORY.md\n团队在上海" });
      expect(res.answer).toContain("周五");
      const askPrompt = llm.calls[llm.calls.length - 1];
      expect(askPrompt).toContain("#a"); // 上下文里有 atom_id
    } finally {
      con.close();
    }
  });

  it("跨文档矛盾被标注", async () => {
    const con = store.openStore(paths);
    try {
      const docB = path.join(tmp, "old-note.md");
      fs.writeFileSync(docB, "# 旧会议纪要\n\n周会时间改到周一下午。\n", "utf-8");
      const llmB: LLMLike = {
        complete: async (p) =>
          p.includes("文档片段")
            ? '[{"type":"decision","content":"周会时间改到周一下午","salience":0.7,"owner":null,"due":null}]'
            : "ok",
      };
      await ingestFile(con, paths, cfg, llmB, docB);
      await ingestFile(con, paths, cfg, new FakeLLM(), path.join(tmp, "report.md"));
      const r = recall(con, cfg, "周会时间", { k: 10 });
      const flagged = r.hits.filter((h) => h.conflict);
      expect(flagged.length).toBeGreaterThan(0);
    } finally {
      con.close();
    }
  });
});
