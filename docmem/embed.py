"""本地 Embedding（1024 维）。

Claude 端点无 embedding 接口，向量化放本地、零额外密钥。所有向量做 L2 归一化，
使 cosine 相似度 = 点积、且与 sqlite-vec 的 L2 距离 KNN 排序一致。

可插拔后端（provider）：
  - ``fastembed``（默认）—— ONNX、无 torch、轻。默认模型 ``multilingual-e5-large``
    （1024 维、多语含中文）。注意 fastembed 0.8.0 不支持 bge-m3。
  - ``sentence_transformers`` —— 可跑 ``bge-m3``（1024 维），但依赖 torch（需手动
    ``uv pip install sentence-transformers``；按需懒加载，不强装）。

实现：
  - :class:`FastEmbedEmbedder`         —— 真实 fastembed（懒加载，首次下载模型）
  - :class:`SentenceTransformerEmbedder` —— 真实 sentence-transformers（懒加载）
  - :class:`HashEmbedder`              —— 确定性占位实现，离线/测试用，零下载
工厂 :func:`make_embedder` 按 config.embedding.provider 选择；
``DOCMEM_EMBED_BACKEND=hash|fastembed|sentence_transformers`` 可覆盖。
"""

from __future__ import annotations

import hashlib
import os
import re
import warnings
from dataclasses import dataclass
from typing import Protocol, Sequence, runtime_checkable

import numpy as np

from .config import Config
from .errors import EmbedError

#: 短名 → fastembed 模型 ID（1024 维多语优先）
_FASTEMBED_IDS = {
    "multilingual-e5-large": "intfloat/multilingual-e5-large",
    "e5-large": "intfloat/multilingual-e5-large",
    "intfloat/multilingual-e5-large": "intfloat/multilingual-e5-large",
    "jina-v3": "jinaai/jina-embeddings-v3",
    "jinaai/jina-embeddings-v3": "jinaai/jina-embeddings-v3",
}

#: 短名 → sentence-transformers 模型 ID
_ST_IDS = {
    "bge-m3": "BAAI/bge-m3",
    "BAAI/bge-m3": "BAAI/bge-m3",
}

_TOKEN_RE = re.compile(r"[\w]+|[一-鿿]", re.UNICODE)


def _l2_normalize(arr: np.ndarray) -> np.ndarray:
    """逐行 L2 归一化；零向量保持为零。"""
    arr = np.asarray(arr, dtype=np.float32)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms == 0.0, 1.0, norms)
    return (arr / norms).astype(np.float32)


@runtime_checkable
class Embedder(Protocol):
    """编码器协议：encode 返回 (n, dimensions) 的 float32、L2 归一化矩阵。"""

    model_name: str
    dimensions: int

    def encode(self, texts: Sequence[str], *, kind: str = "passage") -> np.ndarray: ...


class FastEmbedEmbedder:
    """fastembed 本地编码器（ONNX，无 torch）。模型懒加载（首次 encode 时下载）。"""

    def __init__(
        self,
        model: str = "multilingual-e5-large",
        dimensions: int = 1024,
        cache_dir: str | None = None,
    ):
        self.model_name = model
        self.dimensions = dimensions
        self._model_id = _FASTEMBED_IDS.get(model, model)
        self._cache_dir = cache_dir
        self._model = None  # 懒加载
        # e5 系列需要 query:/passage: 前缀（非对称检索）；bge-m3 等不需要
        self._is_e5 = "e5" in self._model_id.lower()

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        # 受限/代理网络下，Xet 协议会整体卡死；禁用后走标准 HTTPS（经 cas-bridge），
        # 与普通大文件下载一样可重试。用户可显式设 HF_HUB_DISABLE_XET=0 覆盖。
        os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
        try:
            from fastembed import TextEmbedding
        except ImportError as e:  # pragma: no cover
            raise EmbedError("未安装 fastembed，无法本地向量化") from e
        try:
            with warnings.catch_warnings():  # 静音 e5 mean-pooling 等加载期 UserWarning
                warnings.simplefilter("ignore")
                self._model = TextEmbedding(model_name=self._model_id, cache_dir=self._cache_dir)
        except Exception as e:
            raise EmbedError(f"加载 embedding 模型 {self._model_id} 失败：{e}") from e

    def encode(self, texts: Sequence[str], *, kind: str = "passage") -> np.ndarray:
        texts = list(texts)
        if not texts:
            return np.zeros((0, self.dimensions), dtype=np.float32)
        self._ensure_loaded()
        assert self._model is not None
        # e5：索引内容用 "passage: " 前缀、查询用 "query: " 前缀（kind 由调用方指定）
        if self._is_e5 and kind in ("query", "passage"):
            inputs = [f"{kind}: {t}" for t in texts]
        else:
            inputs = texts
        vectors = list(self._model.embed(inputs))
        arr = np.asarray(vectors, dtype=np.float32)
        if arr.ndim != 2 or arr.shape[1] != self.dimensions:
            raise EmbedError(
                f"embedding 维度异常：期望 (*, {self.dimensions})，实际 {arr.shape}"
            )
        return _l2_normalize(arr)


class SentenceTransformerEmbedder:
    """sentence-transformers 本地编码器（可跑 bge-m3）。模型懒加载，torch 按需导入。"""

    def __init__(
        self,
        model: str = "bge-m3",
        dimensions: int = 1024,
        cache_dir: str | None = None,
    ):
        self.model_name = model
        self.dimensions = dimensions
        self._model_id = _ST_IDS.get(model, model)
        self._cache_dir = cache_dir
        self._model = None  # 懒加载

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        try:
            from sentence_transformers import SentenceTransformer
        except ImportError as e:
            raise EmbedError(
                "未安装 sentence-transformers；需 `uv pip install sentence-transformers`（会拉入 torch）"
            ) from e
        try:
            self._model = SentenceTransformer(self._model_id, cache_folder=self._cache_dir)
        except Exception as e:
            raise EmbedError(f"加载 embedding 模型 {self._model_id} 失败：{e}") from e

    def encode(self, texts: Sequence[str], *, kind: str = "passage") -> np.ndarray:
        # bge-m3 等对称模型不需要前缀；kind 保留以统一接口
        texts = list(texts)
        if not texts:
            return np.zeros((0, self.dimensions), dtype=np.float32)
        self._ensure_loaded()
        assert self._model is not None
        arr = self._model.encode(
            texts,
            normalize_embeddings=True,
            convert_to_numpy=True,
        ).astype(np.float32)
        if arr.ndim != 2 or arr.shape[1] != self.dimensions:
            raise EmbedError(
                f"embedding 维度异常：期望 (*, {self.dimensions})，实际 {arr.shape}"
            )
        return arr


class HashEmbedder:
    """确定性「词袋哈希」编码器：相同文本→相同向量，相近文本→相近向量。

    仅供离线/测试，避免下载 2GB 模型。非语义，但满足维度/确定性/可比性。
    """

    def __init__(self, dimensions: int = 1024, model: str = "hash-stub"):
        self.model_name = model
        self.dimensions = dimensions

    def _tokens(self, text: str) -> list[str]:
        return _TOKEN_RE.findall(text.lower())

    def encode(self, texts: Sequence[str], *, kind: str = "passage") -> np.ndarray:
        texts = list(texts)
        out = np.zeros((len(texts), self.dimensions), dtype=np.float32)
        for i, t in enumerate(texts):
            for tok in self._tokens(t):
                digest = hashlib.md5(tok.encode("utf-8")).digest()
                idx = int.from_bytes(digest[:4], "little") % self.dimensions
                sign = 1.0 if digest[4] & 1 else -1.0
                out[i, idx] += sign
        return _l2_normalize(out)


#: provider 别名 → 规范后端名
_PROVIDER_ALIASES = {
    "fastembed": "fastembed",
    "local": "fastembed",  # 兼容旧 config 的 provider: local
    "sentence_transformers": "sentence_transformers",
    "sentence-transformers": "sentence_transformers",
    "st": "sentence_transformers",
    "hash": "hash",
}


def make_embedder(config: Config) -> Embedder:
    """按 config.embedding.provider 构造编码器。

    ``DOCMEM_EMBED_BACKEND=hash|fastembed|sentence_transformers`` 覆盖配置。
    """
    dim = config.embedding.dimensions
    model = config.embedding.model
    override = os.environ.get("DOCMEM_EMBED_BACKEND", "").strip().lower()
    raw = override or config.embedding.provider
    backend = _PROVIDER_ALIASES.get(raw.lower().strip())

    if backend == "hash":
        return HashEmbedder(dimensions=dim)
    if backend == "fastembed":
        return FastEmbedEmbedder(model=model, dimensions=dim)
    if backend == "sentence_transformers":
        return SentenceTransformerEmbedder(model=model, dimensions=dim)
    raise EmbedError(
        f"暂不支持的 embedding 后端：{raw!r}"
        "（可选 fastembed | sentence_transformers | hash）"
    )


@dataclass
class EmbedInfo:
    """doctor 用的 embedding 探测结果（不抛异常，错误进 detail）。"""

    backend: str
    model_name: str
    dimensions: int
    ok: bool
    detail: str


def probe(embedder: Embedder) -> EmbedInfo:
    """编码一小段文本验证可用并报告维度；失败收进 EmbedInfo，不抛异常。"""
    backend = type(embedder).__name__
    try:
        vec = embedder.encode(["docmem 连通性探测 ping"])
        actual_dim = int(vec.shape[1]) if vec.ndim == 2 else -1
        ok = actual_dim == embedder.dimensions
        norm = float(np.linalg.norm(vec[0])) if vec.size else 0.0
        detail = f"编码成功，向量维度={actual_dim}，L2范数≈{norm:.3f}"
        if not ok:
            detail = f"维度不符：期望 {embedder.dimensions}，实际 {actual_dim}"
        return EmbedInfo(backend, embedder.model_name, embedder.dimensions, ok, detail)
    except Exception as e:
        return EmbedInfo(
            backend,
            getattr(embedder, "model_name", "?"),
            getattr(embedder, "dimensions", -1),
            False,
            f"{type(e).__name__}: {e}",
        )


__all__ = [
    "Embedder",
    "FastEmbedEmbedder",
    "SentenceTransformerEmbedder",
    "HashEmbedder",
    "make_embedder",
    "EmbedInfo",
    "probe",
]
