"""配置加载（方案 §7）。

``config.yaml`` 提供旋钮，密钥永远只从环境变量读取。加载顺序：
打包的 ``default_config.yaml`` 为基线 → 记忆库内 ``config.yaml`` 深度覆盖 →
得到类型化的 :class:`Config`。
"""

from __future__ import annotations

import importlib.resources as ir
import os
from dataclasses import dataclass, field
from typing import Any, Literal

import yaml

from .errors import ConfigError
from .paths import MemoryPaths

#: 解析密钥时依次尝试的环境变量（config 指定的优先，再回退标准两个）
_FALLBACK_KEY_ENVS = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")


@dataclass(frozen=True)
class Credential:
    """从环境变量解析到的云端凭据。

    ``scheme`` 决定 anthropic SDK 用哪种鉴权头：
    ``api_key`` → ``x-api-key``；``auth_token`` → ``Authorization: Bearer``。
    名字以 ``AUTH_TOKEN`` 结尾的环境变量按 Bearer 处理。
    """

    value: str
    scheme: Literal["api_key", "auth_token"]
    source_env: str


# --------------------------------------------------------------------------- #
# 工具
# --------------------------------------------------------------------------- #
def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """递归合并 ``override`` 到 ``base`` 的副本上（dict 递归，其余覆盖）。"""
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def bundled_default_text() -> str:
    """打包的默认配置原文（init 时原样写入，保留注释）。"""
    return ir.files("docmem").joinpath("default_config.yaml").read_text("utf-8")


def default_config_dict() -> dict[str, Any]:
    data = yaml.safe_load(bundled_default_text())
    if not isinstance(data, dict):  # pragma: no cover - 打包文件损坏才会发生
        raise ConfigError("default_config.yaml 解析结果不是映射")
    return data


# --------------------------------------------------------------------------- #
# 分节
# --------------------------------------------------------------------------- #
@dataclass
class LLMConfig:
    provider: str = "anthropic"
    base_url: str = "https://api.aicodemirror.com/api/claudecode"
    model: str = "claude-sonnet-4-6"
    api_key_env: str = "ANTHROPIC_API_KEY"
    max_tokens: int = 4096
    timeout: float = 60.0

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "LLMConfig":
        return cls(
            provider=str(d.get("provider", cls.provider)),
            base_url=str(d.get("base_url", cls.base_url)),
            model=str(d.get("model", cls.model)),
            api_key_env=str(d.get("api_key_env", cls.api_key_env)),
            max_tokens=int(d.get("max_tokens", cls.max_tokens)),
            timeout=float(d.get("timeout", cls.timeout)),
        )


@dataclass
class EmbeddingConfig:
    provider: str = "fastembed"  # fastembed | sentence_transformers
    model: str = "multilingual-e5-large"
    dimensions: int = 1024

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "EmbeddingConfig":
        return cls(
            provider=str(d.get("provider", cls.provider)),
            model=str(d.get("model", cls.model)),
            dimensions=int(d.get("dimensions", cls.dimensions)),
        )


@dataclass
class RecallConfig:
    strategy: str = "auto"  # keyword | hybrid | auto
    max_results: int = 5
    rrf_k: int = 60

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "RecallConfig":
        return cls(
            strategy=str(d.get("strategy", cls.strategy)),
            max_results=int(d.get("max_results", cls.max_results)),
            rrf_k=int(d.get("rrf_k", cls.rrf_k)),
        )


@dataclass
class ChunkConfig:
    mode: str = "structure"
    max_tokens: int = 800
    overlap: int = 100

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ChunkConfig":
        return cls(
            mode=str(d.get("mode", cls.mode)),
            max_tokens=int(d.get("max_tokens", cls.max_tokens)),
            overlap=int(d.get("overlap", cls.overlap)),
        )


@dataclass
class IngestConfig:
    chunk: ChunkConfig = field(default_factory=ChunkConfig)
    bm25_language: str = "zh"  # zh(jieba) | en

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "IngestConfig":
        return cls(
            chunk=ChunkConfig.from_dict(d.get("chunk", {}) or {}),
            bm25_language=str(d.get("bm25_language", cls.bm25_language)),
        )


@dataclass
class GovernanceConfig:
    dedup_cosine: float = 0.96          # e5 近义≈0.96、同主题异值≈0.95 → 取 0.96 只判真重复
    conflict_cosine_low: float = 0.90   # 冲突检测「同主题」下界（e5 无关≈0.86、同主题≈0.95）
    conflict_detection: bool = True
    security_scan: bool = True

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "GovernanceConfig":
        return cls(
            dedup_cosine=float(d.get("dedup_cosine", cls.dedup_cosine)),
            conflict_cosine_low=float(d.get("conflict_cosine_low", cls.conflict_cosine_low)),
            conflict_detection=bool(d.get("conflict_detection", cls.conflict_detection)),
            security_scan=bool(d.get("security_scan", cls.security_scan)),
        )


@dataclass
class ProfileConfig:
    memory_char_limit: int = 2200
    user_char_limit: int = 1375
    distill_every_n_atoms: int = 50
    consolidate_threshold: float = 0.8

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "ProfileConfig":
        return cls(
            memory_char_limit=int(d.get("memory_char_limit", cls.memory_char_limit)),
            user_char_limit=int(d.get("user_char_limit", cls.user_char_limit)),
            distill_every_n_atoms=int(d.get("distill_every_n_atoms", cls.distill_every_n_atoms)),
            consolidate_threshold=float(d.get("consolidate_threshold", cls.consolidate_threshold)),
        )


@dataclass
class OffloadConfig:
    enabled: bool = True
    mild_ratio: float = 0.5
    aggressive_ratio: float = 0.85

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "OffloadConfig":
        return cls(
            enabled=bool(d.get("enabled", cls.enabled)),
            mild_ratio=float(d.get("mild_ratio", cls.mild_ratio)),
            aggressive_ratio=float(d.get("aggressive_ratio", cls.aggressive_ratio)),
        )


@dataclass
class PrivacyConfig:
    redact_before_cloud: bool = False

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "PrivacyConfig":
        return cls(redact_before_cloud=bool(d.get("redact_before_cloud", cls.redact_before_cloud)))


# --------------------------------------------------------------------------- #
# 聚合
# --------------------------------------------------------------------------- #
@dataclass
class Config:
    llm: LLMConfig = field(default_factory=LLMConfig)
    embedding: EmbeddingConfig = field(default_factory=EmbeddingConfig)
    recall: RecallConfig = field(default_factory=RecallConfig)
    ingest: IngestConfig = field(default_factory=IngestConfig)
    governance: GovernanceConfig = field(default_factory=GovernanceConfig)
    profile: ProfileConfig = field(default_factory=ProfileConfig)
    offload: OffloadConfig = field(default_factory=OffloadConfig)
    privacy: PrivacyConfig = field(default_factory=PrivacyConfig)

    # ---- 构造 ----
    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Config":
        d = d or {}
        return cls(
            llm=LLMConfig.from_dict(d.get("llm", {}) or {}),
            embedding=EmbeddingConfig.from_dict(d.get("embedding", {}) or {}),
            recall=RecallConfig.from_dict(d.get("recall", {}) or {}),
            ingest=IngestConfig.from_dict(d.get("ingest", {}) or {}),
            governance=GovernanceConfig.from_dict(d.get("governance", {}) or {}),
            profile=ProfileConfig.from_dict(d.get("profile", {}) or {}),
            offload=OffloadConfig.from_dict(d.get("offload", {}) or {}),
            privacy=PrivacyConfig.from_dict(d.get("privacy", {}) or {}),
        )

    @classmethod
    def default(cls) -> "Config":
        """打包默认配置对应的 Config。"""
        return cls.from_dict(default_config_dict())

    @classmethod
    def load(cls, paths: MemoryPaths) -> "Config":
        """打包默认 ← 记忆库内 config.yaml 深度覆盖。文件不存在则取默认。"""
        data = default_config_dict()
        cfg_file = paths.config_file
        if cfg_file.exists():
            try:
                user = yaml.safe_load(cfg_file.read_text("utf-8")) or {}
            except yaml.YAMLError as e:
                raise ConfigError(f"无法解析 {cfg_file}: {e}") from e
            if not isinstance(user, dict):
                raise ConfigError(f"{cfg_file} 顶层必须是映射")
            data = _deep_merge(data, user)
        return cls.from_dict(data)

    # ---- 密钥（永不落盘） ----
    def api_key_env_candidates(self) -> list[str]:
        """按优先级去重后的候选环境变量名。"""
        names = [self.llm.api_key_env, *_FALLBACK_KEY_ENVS]
        return list(dict.fromkeys(n for n in names if n))

    def resolve_credential(self) -> Credential | None:
        """从环境变量解析云端凭据（含鉴权方案）；找不到返回 None。"""
        for name in self.api_key_env_candidates():
            val = os.environ.get(name)
            if val:
                scheme: Literal["api_key", "auth_token"] = (
                    "auth_token" if name.upper().endswith("AUTH_TOKEN") else "api_key"
                )
                return Credential(value=val.strip(), scheme=scheme, source_env=name)
        return None

    def resolve_api_key(self) -> str | None:
        """仅取密钥值；找不到返回 None。"""
        cred = self.resolve_credential()
        return cred.value if cred else None

    def require_credential(self) -> Credential:
        cred = self.resolve_credential()
        if not cred:
            cands = " / ".join(self.api_key_env_candidates())
            raise ConfigError(f"未找到云端 LLM 密钥，请设置环境变量：{cands}")
        return cred


__all__ = [
    "Config",
    "Credential",
    "LLMConfig",
    "EmbeddingConfig",
    "RecallConfig",
    "IngestConfig",
    "ChunkConfig",
    "GovernanceConfig",
    "ProfileConfig",
    "OffloadConfig",
    "PrivacyConfig",
    "bundled_default_text",
    "default_config_dict",
]
