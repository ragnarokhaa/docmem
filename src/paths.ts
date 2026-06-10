/** 记忆库目录布局。默认 ./.docmem/，可用 DOCMEM_HOME 或显式参数覆盖。
 *
 *     <home>/
 *     ├── config.yaml      # 配置
 *     ├── state.db         # SQLite：L0 chunks + L1 atoms + FTS5
 *     ├── refs/<doc_id>/   # L0 原文卸载（source.<ext> + chunk-*.md）
 *     ├── scenarios/       # L2 可读摘要
 *     ├── canvas/          # Mermaid 画布
 *     ├── profile/         # L3 冻结顶层（MEMORY.md + USER.md）
 *     └── logs/
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_HOME_DIRNAME = ".docmem";
export const ENV_HOME = "DOCMEM_HOME";

export function resolveHome(explicit?: string | null): string {
  if (explicit) return path.resolve(explicit);
  const env = process.env[ENV_HOME];
  if (env) return path.resolve(env);
  return path.resolve(process.cwd(), DEFAULT_HOME_DIRNAME);
}

export class MemoryPaths {
  constructor(readonly home: string) {}

  static resolve(explicit?: string | null): MemoryPaths {
    return new MemoryPaths(resolveHome(explicit));
  }

  get configFile(): string { return path.join(this.home, "config.yaml"); }
  get dbFile(): string { return path.join(this.home, "state.db"); }

  get refsDir(): string { return path.join(this.home, "refs"); }
  get scenariosDir(): string { return path.join(this.home, "scenarios"); }
  get canvasDir(): string { return path.join(this.home, "canvas"); }
  get profileDir(): string { return path.join(this.home, "profile"); }
  get logsDir(): string { return path.join(this.home, "logs"); }

  get memoryMd(): string { return path.join(this.profileDir, "MEMORY.md"); }
  get userMd(): string { return path.join(this.profileDir, "USER.md"); }

  refsDocDir(docId: string): string { return path.join(this.refsDir, docId); }
  scenarioFile(docId: string): string { return path.join(this.scenariosDir, `${docId}.md`); }
  canvasFile(runId: string): string { return path.join(this.canvasDir, `${runId}.mmd`); }

  allDirs(): string[] {
    return [this.home, this.refsDir, this.scenariosDir, this.canvasDir, this.profileDir, this.logsDir];
  }

  ensureDirs(): void {
    for (const d of this.allDirs()) fs.mkdirSync(d, { recursive: true });
  }

  isInitialized(): boolean {
    return fs.existsSync(this.configFile) && fs.existsSync(this.dbFile);
  }
}
