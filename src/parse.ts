/** 文档解析 → 纯文本。
 *
 * 内置 md/txt（零依赖）。pdf/docx/pptx 解析库体积大，不进默认依赖；
 * 需要时可先转成 md/txt 再 ingest（报错信息里有提示）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

import YAML from "yaml";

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

/** 剥离并解析 YAML frontmatter（Obsidian / Jekyll 风格）。
 * 无 frontmatter 时 data=null、body=原文；YAML 非法时仍从正文剥离但 data=null。 */
export function extractFrontmatter(input: string): { data: Record<string, unknown> | null; body: string } {
  const lines = input.split("\n");
  if ((lines[0] ?? "").trim() !== "---") return { data: null, body: input };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: null, body: input };
  const fmText = lines.slice(1, end).join("\n");
  const body = lines.slice(end + 1).join("\n");
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = YAML.parse(fmText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    /* frontmatter YAML 非法：忽略结构化数据，但仍从正文剥离 */
  }
  return { data, body };
}

/** 解析单个文件。不支持/空文本均抛 ParseError。 */
export function parseFile(p: string): ParsedDoc {
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    throw new ParseError(`文件不存在或不是文件：${p}`);
  }
  const ext = path.extname(p).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) {
    if ([".pdf", ".docx", ".pptx"].includes(ext)) {
      throw new ParseError(`暂不内置 ${ext} 解析；请先转成 md/txt 再 ingest`);
    }
    throw new ParseError(`不支持的格式：${ext}（支持 ${[...SUPPORTED_EXTS].sort().join(", ")}）`);
  }

  const raw = normalizeNewlines(readText(p));
  if (!raw.trim()) throw new ParseError(`解析得到空文本：${p}`);

  // 剥离 frontmatter：正文不含元数据；标题优先取 frontmatter.title
  const { data: frontmatter, body } = extractFrontmatter(raw);
  const text = body;
  if (!text.trim()) throw new ParseError(`解析得到空文本（仅有 frontmatter）：${p}`);

  const stem = path.basename(p, ext);
  const fmTitle = frontmatter && typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
  let title: string;
  if (fmTitle) {
    title = fmTitle;
  } else if (ext === ".md" || ext === ".markdown") {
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
