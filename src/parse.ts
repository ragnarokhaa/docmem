/** 文档解析 → 纯文本。
 *
 * 轻量化决定：TS 版只内置 md/txt（零依赖）。pdf/docx/pptx 解析库体积大，
 * 不进默认依赖；需要时可先转成 md/txt 再 ingest（报错信息里有提示）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { ParseError } from "./errors.js";

export const SUPPORTED_EXTS = new Set([".md", ".markdown", ".txt", ".text"]);

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/m;

export interface ParsedDoc {
  path: string;
  ext: string;
  title: string;
  text: string;
}

export function isSupported(p: string): boolean {
  return SUPPORTED_EXTS.has(path.extname(p).toLowerCase());
}

/** 解析单个文件。不支持/空文本均抛 ParseError。 */
export function parseFile(p: string): ParsedDoc {
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    throw new ParseError(`文件不存在或不是文件：${p}`);
  }
  const ext = path.extname(p).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) {
    if ([".pdf", ".docx", ".pptx"].includes(ext)) {
      throw new ParseError(`TS 轻量版暂不内置 ${ext} 解析；请先转成 md/txt 再 ingest`);
    }
    throw new ParseError(`不支持的格式：${ext}（支持 ${[...SUPPORTED_EXTS].sort().join(", ")}）`);
  }

  let text = normalizeNewlines(readText(p));
  if (!text.trim()) throw new ParseError(`解析得到空文本：${p}`);

  const stem = path.basename(p, ext);
  let title: string;
  if (ext === ".md" || ext === ".markdown") {
    title = mdTitle(text) || stem;
  } else {
    title = firstNonemptyLine(text) || stem;
  }
  title = (title || stem).trim().slice(0, 200) || stem;
  return { path: p, ext, title, text };
}

function readText(p: string): string {
  const buf = fs.readFileSync(p);
  for (const enc of ["utf-8", "gb18030"]) {
    try {
      return new TextDecoder(enc, { fatal: true, ignoreBOM: false }).decode(buf);
    } catch {
      continue;
    }
  }
  return new TextDecoder("utf-8").decode(buf); // 替换非法字节兜底
}

function normalizeNewlines(s: string): string {
  return s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function firstNonemptyLine(text: string): string {
  for (const ln of text.split("\n")) {
    if (ln.trim()) return ln.trim();
  }
  return "";
}

function mdTitle(text: string): string {
  const m = HEADING_RE.exec(text);
  if (m) return m[2].trim();
  return firstNonemptyLine(text);
}
