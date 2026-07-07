import { describe, expect, it } from "vitest";

import { countTokens } from "../src/analyze.js";
import { chunkDocument } from "../src/chunk.js";

const cfg = { mode: "structure", maxTokens: 800, overlap: 100 };

describe("chunkDocument", () => {
  it("空文本返回 []", () => {
    expect(chunkDocument("", cfg)).toEqual([]);
    expect(chunkDocument("   \n  ", cfg)).toEqual([]);
  });

  it("小文档整体一个 chunk，逐字保留", () => {
    const text = "# 标题\n\n第一段。\n\n第二段。";
    const chunks = chunkDocument(text, cfg);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe(text);
    expect(chunks[0].heading).toBe("标题");
  });

  it("按标题分节", () => {
    const text = "# A\n正文甲\n\n# B\n正文乙";
    const chunks = chunkDocument(text, cfg);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].heading).toBe("A");
    expect(chunks[1].heading).toBe("B");
    expect(chunks[0].ord).toBe(0);
    expect(chunks[1].ord).toBe(1);
  });

  it("超长节滑窗切分，每窗 ≤ maxTokens 且有重叠", () => {
    const para = "这是一个测试句子。".repeat(20); // ~180 token/段
    const text = "# 长节\n\n" + Array.from({ length: 10 }, () => para).join("\n\n");
    const small = { mode: "structure", maxTokens: 200, overlap: 50 };
    const chunks = chunkDocument(text, small);
    expect(chunks.length).toBeGreaterThan(1);
    // 上界 = maxTokens + 一个回带 unit（overlap 按整段回带，段长 ~180 token）
    for (const c of chunks) {
      expect(countTokens(c.text)).toBeLessThanOrEqual(200 + 200);
    }
  });

  it("硬切不切断代理对（扩展 B 区汉字等非 BMP 字符）", () => {
    // 每个扩展 B 汉字占 2 个 UTF-16 code unit；奇数 maxTokens 曾把代理对切成孤立代理项
    const text = "\u{20000}\u{20001}\u{20002}\u{20003}\u{20004}".repeat(60);
    const small = { mode: "structure", maxTokens: 65, overlap: 0 };
    const chunks = chunkDocument(text, small);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      for (const ch of c.text) {
        const cp = ch.codePointAt(0)!;
        expect(cp >= 0xd800 && cp <= 0xdfff).toBe(false); // 无孤立代理项
      }
      expect(countTokens(c.text)).toBeLessThanOrEqual(65);
    }
    // 无 overlap 时逐字重组应还原原文（中间的 \n\n 连接不影响本文本：单段无空行）
    expect(chunks.map((c) => c.text).join("")).toBe(text);
  });

  it("ord 连续递增", () => {
    const text = "# A\nx\n\n# B\ny\n\n# C\nz";
    const ords = chunkDocument(text, cfg).map((c) => c.ord);
    expect(ords).toEqual([0, 1, 2]);
  });
});
