/** Markdown → 飞书 docx 块（children 数组）。
 *
 * 覆盖标题(h1-h9) / 段落 / 有序·无序列表 / 代码围栏 / 引用；其余按纯文本降级。
 * 内联格式（粗体、链接等）暂保留为原文文本。纯函数，便于用 fixture 测试。
 *
 * 飞书 block_type 约定：2=text，3..11=heading1..heading9，12=bullet，13=ordered，14=code，15=quote。
 */

export type FeishuBlock = Record<string, unknown>;

const HEADING_TYPE = [3, 4, 5, 6, 7, 8, 9, 10, 11];
const HEADING_KEY = [
  "heading1",
  "heading2",
  "heading3",
  "heading4",
  "heading5",
  "heading6",
  "heading7",
  "heading8",
  "heading9",
];

function block(blockType: number, key: string, content: string): FeishuBlock {
  return { block_type: blockType, [key]: { elements: [{ text_run: { content } }] } };
}

export function markdownToBlocks(md: string): FeishuBlock[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: FeishuBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // 代码围栏 ``` ... ```
    if (trimmed.startsWith("```")) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i++;
      }
      i++; // 跳过结束围栏
      out.push(block(14, "code", code.join("\n")));
      continue;
    }

    if (!trimmed) {
      i++;
      continue; // 跳过空行
    }

    const h = /^(#{1,9})\s+(.*)$/.exec(trimmed);
    if (h) {
      const level = h[1].length;
      out.push(block(HEADING_TYPE[level - 1], HEADING_KEY[level - 1], h[2].trim()));
      i++;
      continue;
    }

    const q = /^>\s?(.*)$/.exec(trimmed);
    if (q) {
      out.push(block(15, "quote", q[1]));
      i++;
      continue;
    }

    const ol = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (ol) {
      out.push(block(13, "ordered", ol[1]));
      i++;
      continue;
    }

    const ul = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (ul) {
      out.push(block(12, "bullet", ul[1]));
      i++;
      continue;
    }

    out.push(block(2, "text", trimmed));
    i++;
  }
  return out;
}
