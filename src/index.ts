/** docmem 公共 API。 */

export * from "./errors.js";
export { MemoryPaths, resolveHome, DEFAULT_HOME_DIRNAME, ENV_HOME } from "./paths.js";
export { Config, DEFAULT_CONFIG_YAML } from "./config.js";
export type { Credential, ObsidianConfig, FeishuConfig, ServiceConfig } from "./config.js";
export { parseJsonArray, parseJsonObject } from "./jsonutil.js";
export { countTokens, ftsTokenize, ftsQuery, segment, simTokens, jaccard } from "./analyze.js";
export { parseFile, isSupported, extractFrontmatter, SUPPORTED_EXTS } from "./parse.js";
export type { ParsedDoc } from "./parse.js";
export { chunkDocument } from "./chunk.js";
export type { Chunk } from "./chunk.js";
export { scanText, stripInvisible, SecurityReport } from "./security.js";
export * as store from "./store.js";
export { LLMClient, probe } from "./llm.js";
export type { LLMLike, LLMInfo } from "./llm.js";
export { extractAtoms, ATOM_TYPES } from "./extract.js";
export type { CandidateAtom } from "./extract.js";
export { govern, looksContradictory, GovernResult } from "./govern.js";
export { ingestFile, ingestPaths, collectFiles, makeDocId, fileHash, reportCounts } from "./ingest.js";
export type { IngestReport, DocIngestReport } from "./ingest.js";
export { summarizeDocument, buildCanvas, parseRefs, iterRefLines, validate } from "./summarize.js";
export type { SummaryResult } from "./summarize.js";
export { recall, answer } from "./recall.js";
export type { RecallResult, RecallHit, AskResult } from "./recall.js";
export { loadDotenv } from "./dotenv.js";
export { Engine } from "./engine.js";
export type {
  EngineOptions,
  DoctorReport,
  DoctorStorage,
  DoctorL3Usage,
  SummarizeOutcome,
  SummaryValidation,
  SummaryDrill,
  DoctorObsidian,
  DoctorFeishu,
} from "./engine.js";
export { startWorkers } from "./service/runtime.js";
export type { WorkerEvent, WorkerHandle } from "./service/runtime.js";
export * as obsidian from "./adapters/obsidian.js";
export type { ObsidianOptions, ExportResult, WatchEvent } from "./adapters/obsidian.js";
export * as feishu from "./adapters/feishu/index.js";
export { HttpFeishuClient, clientFromEnv, markdownToBlocks } from "./adapters/feishu/index.js";
export type { FeishuClient, FeishuCredentials, FeishuBlock, FeishuImportResult, FeishuExportResult } from "./adapters/feishu/index.js";
