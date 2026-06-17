/** 前台 TUI 单进程内的后台 worker 编排。
 *
 * 按配置启动：Obsidian Vault 监听（service.watch.enabled + obsidian.vault_path）、
 * 飞书定时导入（feishu.sync.interval_minutes > 0）。返回 stop 句柄，TUI 退出时调用。
 * 没有可启动项时返回空句柄（不起任何定时器/监听），不影响纯 CLI / 测试。
 */

import * as feishu from "../adapters/feishu/index.js";
import { watchVault } from "../adapters/obsidian.js";
import type { Engine } from "../engine.js";
import { reportCounts } from "../ingest.js";

export interface WorkerEvent {
  source: "obsidian" | "feishu";
  type: "ingested" | "error" | "info";
  message: string;
  at: number;
}

export interface WorkerHandle {
  stop: () => void;
  active: string[];
}

export function startWorkers(engine: Engine, onEvent?: (e: WorkerEvent) => void): WorkerHandle {
  const stops: Array<() => void> = [];
  const active: string[] = [];
  const emit = (e: Omit<WorkerEvent, "at">) => onEvent?.({ ...e, at: Date.now() });

  // Obsidian 监听：变更防抖后自动 ingest
  if (engine.cfg.service.watchEnabled && engine.cfg.obsidian.vaultPath) {
    try {
      const w = watchVault(engine, { debounceMs: engine.cfg.service.watchDebounceMs }, (ev) => {
        if (ev.type === "ingested") {
          emit({ source: "obsidian", type: "ingested", message: `自动导入 ${ev.files?.length ?? 0} 个变更文件` });
        } else {
          emit({ source: "obsidian", type: "error", message: ev.error ?? "watch 错误" });
        }
      });
      stops.push(w.close);
      active.push(`Obsidian 监听（${engine.cfg.obsidian.vaultPath}）`);
    } catch (e) {
      emit({ source: "obsidian", type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  // 飞书定时导入
  const mins = engine.cfg.feishu.syncIntervalMinutes;
  if (mins > 0) {
    let client: feishu.FeishuClient | null = null;
    try {
      client = feishu.clientFromEnv(engine.cfg.feishu);
    } catch (e) {
      emit({ source: "feishu", type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    if (client) {
      const c = client;
      let running = false;
      const tick = async () => {
        if (running) return;
        running = true;
        try {
          const r = await feishu.importFeishu(engine, c, { noLlm: !engine.hasCredential() });
          const cc = reportCounts(r.report);
          emit({ source: "feishu", type: "ingested", message: `定时导入 ${r.files.length} 篇 · 入库 ${cc.nIngested}` });
        } catch (e) {
          emit({ source: "feishu", type: "error", message: e instanceof Error ? e.message : String(e) });
        } finally {
          running = false;
        }
      };
      const timer = setInterval(tick, mins * 60_000);
      if (typeof timer.unref === "function") timer.unref(); // 不阻止进程退出
      stops.push(() => clearInterval(timer));
      active.push(`飞书定时导入（每 ${mins} 分钟）`);
    }
  }

  return { stop: () => stops.forEach((s) => s()), active };
}
