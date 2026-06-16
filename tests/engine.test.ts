/** Engine 门面：生命周期 + 结构化结果。LLM 路径用注入的 FakeLLM，不出网。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Engine } from "../src/engine.js";
import { StoreError } from "../src/errors.js";
import type { CompleteOptions, LLMLike } from "../src/llm.js";

let tmp: string;
let home: string;
let docPath: string;

const DOC = `# 三月项目周报

## 决策
本周确定 API 网关选型为 Kong。周会时间改到周五下午。

## 行动项
张三负责完成数据库迁移，截止 3 月 20 日。
`;

/** 与 pipeline 测试一致的假 LLM：抽取请求按 chunk 返回原子，问答请求返回固定回答。 */
class FakeLLM implements LLMLike {
  async complete(prompt: string, _opts?: CompleteOptions): Promise<string> {
    if (prompt.includes("文档片段")) {
      const chunk = prompt.split("<<<")[1] ?? "";
      const out: string[] = [];
      if (chunk.includes("Kong")) out.push('{"type":"decision","content":"API 网关选型为 Kong","salience":0.9,"owner":null,"due":null}');
      if (chunk.includes("周五")) out.push('{"type":"decision","content":"周会时间改到周五下午","salience":0.7,"owner":null,"due":null}');
      if (chunk.includes("张三")) out.push('{"type":"action_item","content":"张三完成数据库迁移","salience":0.8,"owner":"张三","due":"3月20日"}');
      return "[" + out.join(",") + "]";
    }
    return "周会改到了周五下午 [ref:placeholder]";
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-engine-"));
  home = path.join(tmp, ".docmem");
  docPath = path.join(tmp, "report.md");
  fs.writeFileSync(docPath, DOC, "utf-8");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Engine 生命周期", () => {
  it("init 幂等并建库；doctor 在 --no-llm 下给出结构化报告且 overallOk", async () => {
    const r1 = Engine.init({ home });
    expect(r1.createdDb).toBe(true);
    expect(fs.existsSync(path.join(home, "state.db"))).toBe(true);
    const r2 = Engine.init({ home });
    expect(r2.alreadyInitialized).toBe(true);

    const rep = await Engine.doctor({ home, noLlm: true });
    expect(rep.storage.dbExists).toBe(true);
    expect(rep.storage.schemaComplete).toBe(true);
    expect(rep.noLlm).toBe(true);
    expect(rep.llmProbe).toBeNull();
    expect(rep.overallOk).toBe(true);
  });

  it("doctor 在库不存在时报告 dbExists=false 且 overallOk=false", async () => {
    const rep = await Engine.doctor({ home, noLlm: true });
    expect(rep.storage.dbExists).toBe(false);
    expect(rep.overallOk).toBe(false);
  });

  it("open 未初始化抛 StoreError", () => {
    expect(() => Engine.open({ home })).toThrow(StoreError);
  });
});

describe("Engine 管线", () => {
  it("--no-llm ingest 只建 L0（0 原子），actionItems 为空", async () => {
    Engine.init({ home });
    const eng = Engine.open({ home });
    try {
      const rep = await eng.ingest([docPath], { noLlm: true });
      expect(rep.docs).toHaveLength(1);
      expect(rep.docs[0].nChunks).toBeGreaterThan(0);
      expect(rep.docs[0].nAtoms).toBe(0);
      expect(eng.actionItems()).toHaveLength(0);
    } finally {
      eng.close();
    }
  });

  it("注入 FakeLLM：ingest→recall→drillDown→summarize 全链路结构化", async () => {
    Engine.init({ home });
    const eng = Engine.open({ home, llm: new FakeLLM() });
    try {
      const ing = await eng.ingest([docPath]);
      expect(ing.docs[0].nAtoms).toBeGreaterThan(0);

      const r = eng.recall("周会改到周几");
      expect(r.hits.length).toBeGreaterThan(0);
      expect(r.hits[0].atom.content).toContain("周五");

      const chunk = eng.drillDown(r.hits[0].atom.source_ref);
      expect(chunk).not.toBeNull();

      // summarize 的 outcome 是 Engine 新增的组装逻辑：markdown + ref 校验 + 一次下钻
      const outcome = await eng.summarize(docPath);
      expect(outcome.validation.nLines).toBeGreaterThan(0);
      expect(outcome.validation.withRef).toBe(outcome.validation.nLines);
      expect(outcome.validation.unresolved).toHaveLength(0);
      expect(outcome.markdown).toContain("[ref:");
      expect(outcome.drill).not.toBeNull();
      expect(outcome.drill!.chunk).not.toBeNull();

      expect(eng.actionItems().length).toBeGreaterThan(0);
    } finally {
      eng.close();
    }
  });
});
