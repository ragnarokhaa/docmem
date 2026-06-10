import { describe, expect, it } from "vitest";

import { countTokens, ftsQuery, ftsTokenize, jaccard, simTokens } from "../src/analyze.js";

describe("countTokens", () => {
  it("英文词/数字串各 1，CJK 每字 1", () => {
    expect(countTokens("hello world 123")).toBe(3);
    expect(countTokens("向量召回")).toBe(4);
    expect(countTokens("")).toBe(0);
  });
});

describe("ftsTokenize", () => {
  it("中文切词后空格连接，可被 unicode61 索引", () => {
    const out = ftsTokenize("向量召回测试", "zh");
    expect(out).toContain(" ");
    expect(out.replaceAll(" ", "")).toBe("向量召回测试");
  });

  it("英文原样返回", () => {
    expect(ftsTokenize("Hello World", "en")).toBe("Hello World");
  });

  it("空文本返回空串", () => {
    expect(ftsTokenize("  ", "zh")).toBe("");
  });
});

describe("ftsQuery", () => {
  it("生成去重 OR 表达式", () => {
    const q = ftsQuery("向量 向量 召回", "zh");
    expect(q).toBeTruthy();
    expect(q).toContain(" OR ");
    expect(q).toContain('"向量"');
  });

  it("纯标点返回 null", () => {
    expect(ftsQuery("！？。", "zh")).toBeNull();
    expect(ftsQuery("", "zh")).toBeNull();
  });
});

describe("simTokens / jaccard", () => {
  it("相同句子 Jaccard = 1", () => {
    const a = simTokens("周会改到周五下午", "zh");
    expect(jaccard(a, simTokens("周会改到周五下午", "zh"))).toBe(1);
  });

  it("无关句子 Jaccard 低", () => {
    const a = simTokens("周会改到周五下午", "zh");
    const b = simTokens("数据库迁移完成", "zh");
    expect(jaccard(a, b)).toBeLessThan(0.2);
  });

  it("空集返回 0", () => {
    expect(jaccard(new Set(), simTokens("x", "zh"))).toBe(0);
  });
});
