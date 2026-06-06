"""docmem 统一异常类型。"""

from __future__ import annotations


class DocmemError(Exception):
    """所有 docmem 异常的基类。"""


class ConfigError(DocmemError):
    """配置缺失、字段非法或解析失败。"""


class StoreError(DocmemError):
    """SQLite/schema/扩展加载相关错误。"""


class LLMError(DocmemError):
    """云端 LLM（AICodeMirror）调用或鉴权失败。"""


class EmbedError(DocmemError):
    """本地 embedding 加载或编码失败。"""


class ParseError(DocmemError):
    """文档解析失败（格式不支持、解析库缺失、文件损坏或空文本）。"""


class IngestError(DocmemError):
    """Ingest 管线编排错误（切分为空、写入失败等）。"""


class SummarizeError(DocmemError):
    """Summarize（L2）编排错误（文档不存在、无原子可摘要等）。"""


class RecallError(DocmemError):
    """召回 / 问答错误。"""


class ProfileError(DocmemError):
    """L3 蒸馏 / 容量治理 / memory 手改错误。"""


class DigestError(DocmemError):
    """周报 / 主题摘要错误。"""


__all__ = [
    "DocmemError",
    "ConfigError",
    "StoreError",
    "LLMError",
    "EmbedError",
    "ParseError",
    "IngestError",
    "SummarizeError",
    "RecallError",
    "ProfileError",
    "DigestError",
]
