import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ftsTokenize, ftsQuery } from "../src/analyze.js";
import { MemoryPaths } from "../src/paths.js";
import * as store from "../src/store.js";

let tmp: string;
let paths: MemoryPaths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-test-"));
  paths = new MemoryPaths(path.join(tmp, ".docmem"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function seed(con: store.DB) {
  store.insertDocument(con, { docId: "d1", path: "/x/a.md", title: "甲", hash: "h1", mtime: 1 });
  store.insertChunk(con, {
    chunkId: "d1#c0000", docId: "d1", ord: 0, text: "周会改到周五下午",
    refPath: "", tokenLen: 8, ftsText: ftsTokenize("周会改到周五下午", "zh"),
  });
  store.insertAtom(con, {
    atomId: "d1#a0000", docId: "d1", chunkId: "d1#c0000", type: "decision",
    content: "周会改到周五下午", salience: 0.8, sourceRef: "d1#c0000",
    ftsText: ftsTokenize("周会改到周五下午", "zh"),
  });
}

describe("initMemory", () => {
  it("幂等：重复 init 不破坏", () => {
    const r1 = store.initMemory(paths);
    expect(r1.createdDb).toBe(true);
    expect(r1.wroteConfig).toBe(true);
    const r2 = store.initMemory(paths);
    expect(r2.alreadyInitialized).toBe(true);
    expect(r2.createdDb).toBe(false);
    expect(r2.wroteConfig).toBe(false);
  });

  it("建齐全部表", () => {
    store.initMemory(paths);
    const con = store.openStore(paths);
    try {
      const tables = store.listTables(con);
      for (const t of store.EXPECTED_TABLES) expect(tables).toContain(t);
      expect(store.fts5Available(con)).toBe(true);
    } finally {
      con.close();
    }
  });
});

describe("CRUD + FTS + 下钻", () => {
  it("searchAtoms 中文关键词命中", () => {
    store.initMemory(paths);
    const con = store.openStore(paths);
    try {
      seed(con);
      const rows = store.searchAtoms(con, ftsQuery("周五的周会", "zh"), 10);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].atom_id).toBe("d1#a0000");
    } finally {
      con.close();
    }
  });

  it("drillDown：atom_id / chunk_id / source_ref 都能解析回 chunk", () => {
    store.initMemory(paths);
    const con = store.openStore(paths);
    try {
      seed(con);
      for (const ref of ["d1#a0000", "d1#c0000"]) {
        const row = store.drillDown(con, ref);
        expect(row?.chunk_id).toBe("d1#c0000");
        expect(row?.text).toBe("周会改到周五下午");
      }
      expect(store.drillDown(con, "不存在")).toBeNull();
    } finally {
      con.close();
    }
  });

  it("deleteDocumentCascade 连 FTS 影子行一起删", () => {
    store.initMemory(paths);
    const con = store.openStore(paths);
    try {
      seed(con);
      store.deleteDocumentCascade(con, "d1");
      expect(store.getDocument(con, "d1")).toBeNull();
      expect(store.countAtoms(con)).toBe(0);
      expect(store.searchAtoms(con, ftsQuery("周会", "zh"), 10)).toHaveLength(0);
    } finally {
      con.close();
    }
  });

  it("findDocument 支持前缀/标题模糊", () => {
    store.initMemory(paths);
    const con = store.openStore(paths);
    try {
      seed(con);
      expect(store.findDocument(con, "d1")?.doc_id).toBe("d1");
      expect(store.findDocument(con, "甲")?.doc_id).toBe("d1");
      expect(store.findDocument(con, "a.md")?.doc_id).toBe("d1");
    } finally {
      con.close();
    }
  });
});
