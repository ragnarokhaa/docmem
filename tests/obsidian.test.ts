/** Obsidian 适配器：frontmatter 解析、目录排除、导入→摘要→导出 round trip。注入 FakeLLM，不出网。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as obsidian from "../src/adapters/obsidian.js";
import { Engine } from "../src/engine.js";
import type { CompleteOptions, LLMLike } from "../src/llm.js";
import { extractFrontmatter } from "../src/parse.js";

let tmp: string;
let vault: string;
let home: string;
let note1: string;

const NOTE = `---
title: 周报
tags: [周报, 项目]
---
# 三月项目周报

## 决策
本周确定 API 网关选型为 Kong。周会时间改到周五下午。

## 行动项
张三负责完成数据库迁移，截止 3 月 20 日。
`;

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
    return "确定性回退";
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-obs-"));
  vault = path.join(tmp, "vault");
  home = path.join(tmp, ".docmem");
  note1 = path.join(vault, "weekly.md");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(note1, NOTE, "utf-8");
  fs.mkdirSync(path.join(vault, "Templates"), { recursive: true });
  fs.writeFileSync(path.join(vault, "Templates", "tmpl.md"), "# 模板\n占位\n", "utf-8");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  fs.writeFileSync(path.join(vault, ".obsidian", "app.json"), "{}", "utf-8");
  Engine.init({ home });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("frontmatter", () => {
  it("解析并剥离 YAML frontmatter", () => {
    const { data, body } = extractFrontmatter("---\ntitle: A\ntags: [x]\n---\nhello world");
    expect(data?.title).toBe("A");
    expect(body.trim()).toBe("hello world");
  });
  it("无 frontmatter 时 data=null、正文不变", () => {
    const { data, body } = extractFrontmatter("# 标题\n正文");
    expect(data).toBeNull();
    expect(body).toContain("正文");
  });
});

describe("collectVaultFiles", () => {
  it("跳过隐藏目录与排除目录", () => {
    const files = obsidian.collectVaultFiles(vault, ["Templates", "docmem"]);
    expect(files).toHaveLength(1);
    expect(files[0]).toBe(note1);
  });
});

describe("import → summarize → export", () => {
  it("导入(取标题自 frontmatter) → 导出(frontmatter+wikilink+镜像 chunk)，再导入排除输出目录", async () => {
    const eng = Engine.open({ home, llm: new FakeLLM() });
    try {
      const imp = await obsidian.importVault(eng, { vaultPath: vault, noLlm: false });
      expect(imp.files).toHaveLength(1); // Templates / .obsidian 被排除
      expect(imp.report.docs[0].title).toBe("周报"); // 标题取自 frontmatter
      expect(imp.report.docs[0].nAtoms).toBeGreaterThan(0);

      await eng.summarize(note1); // 生成 L2 摘要（含 [ref:...]）

      const exp = obsidian.exportVault(eng, { vaultPath: vault });
      expect(exp.summaries).toHaveLength(1);
      expect(exp.mirroredChunks).toBeGreaterThan(0);

      const out = fs.readFileSync(exp.summaries[0], "utf-8");
      expect(out.startsWith("---\n")).toBe(true); // 带 frontmatter
      expect(out).toContain("docmem_generated: true");
      expect(out).toContain("[["); // [ref:] 已转 wikilink

      // 再次导入应排除输出目录 docmem/，不会把生成的摘要当输入
      const imp2 = await obsidian.importVault(eng, { vaultPath: vault, noLlm: true });
      expect(imp2.files.some((f) => f.includes(`${path.sep}docmem${path.sep}`))).toBe(false);
    } finally {
      eng.close();
    }
  });
});
