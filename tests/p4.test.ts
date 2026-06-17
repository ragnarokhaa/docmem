/** P4 打磨：retryAsync 退避、doctor 集成体检字段、startWorkers 守卫。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { retryAsync } from "../src/adapters/feishu/client.js";
import { Engine } from "../src/engine.js";
import { startWorkers } from "../src/service/runtime.js";

const noSleep = async () => {};

describe("retryAsync 退避重试", () => {
  it("可重试错误：失败若干次后成功", async () => {
    let n = 0;
    const r = await retryAsync(
      async () => {
        n++;
        if (n < 3) throw new Error("rate-limit");
        return "ok";
      },
      { retries: 5, isRetriable: () => true, sleep: noSleep },
    );
    expect(r).toBe("ok");
    expect(n).toBe(3);
  });

  it("超过次数后抛出（初次 + retries 次）", async () => {
    let n = 0;
    await expect(
      retryAsync(
        async () => {
          n++;
          throw new Error("rate-limit");
        },
        { retries: 2, isRetriable: () => true, sleep: noSleep },
      ),
    ).rejects.toThrow();
    expect(n).toBe(3);
  });

  it("不可重试错误：立即抛出", async () => {
    let n = 0;
    await expect(
      retryAsync(
        async () => {
          n++;
          throw new Error("fatal");
        },
        { retries: 5, isRetriable: () => false, sleep: noSleep },
      ),
    ).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe("doctor 集成体检 + startWorkers 守卫", () => {
  let tmp: string;
  let home: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docmem-p4-"));
    home = path.join(tmp, ".docmem");
    Engine.init({ home });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("默认未配置：obsidian/feishu 报告状态但不影响 overallOk", async () => {
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    const rep = await Engine.doctor({ home, noLlm: true });
    expect(rep.obsidian.configured).toBe(false);
    expect(rep.feishu.credsPresent).toBe(false);
    expect(rep.feishu.reachable).toBeNull();
    expect(rep.overallOk).toBe(true);
  });

  it("默认配置不启动任何后台 worker，stop 安全", () => {
    const eng = Engine.open({ home });
    try {
      const h = startWorkers(eng);
      expect(h.active).toHaveLength(0);
      expect(() => h.stop()).not.toThrow();
    } finally {
      eng.close();
    }
  });
});
