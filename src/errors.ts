/** docmem 统一异常类型。 */

export class DocmemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ConfigError extends DocmemError {}
export class StoreError extends DocmemError {}
export class LLMError extends DocmemError {}
export class ParseError extends DocmemError {}
export class IngestError extends DocmemError {}
export class SummarizeError extends DocmemError {}
export class RecallError extends DocmemError {}
export class FeishuError extends DocmemError {}
