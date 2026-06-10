import { describe, expect, it } from "vitest";

import { parseJsonArray, parseJsonObject } from "../src/jsonutil.js";

describe("parseJsonArray", () => {
  it("解析裸数组", () => {
    expect(parseJsonArray('[{"a":1}]')).toEqual([{ a: 1 }]);
  });

  it("剥掉 ```json 围栏与前后解释", () => {
    const raw = '好的，结果如下：\n```json\n[{"type":"fact","content":"x"}]\n```\n以上。';
    expect(parseJsonArray(raw)).toEqual([{ type: "fact", content: "x" }]);
  });

  it("截断的数组补 ] 兜底", () => {
    expect(parseJsonArray('[{"a":1},{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("字符串内括号不干扰配对", () => {
    expect(parseJsonArray('[{"a":"[x]"}] 尾巴')).toEqual([{ a: "[x]" }]);
  });

  it("无 JSON 返回 []", () => {
    expect(parseJsonArray("没有任何结构")).toEqual([]);
    expect(parseJsonArray("")).toEqual([]);
  });
});

describe("parseJsonObject", () => {
  it("取出首个对象", () => {
    expect(parseJsonObject('前缀 {"k": [1,2]} 后缀')).toEqual({ k: [1, 2] });
  });

  it("截断的对象补闭合兜底", () => {
    expect(parseJsonObject('{"k": [1,2]')).toEqual({ k: [1, 2] });
  });

  it("失败返回 {}", () => {
    expect(parseJsonObject("oops")).toEqual({});
  });
});
