"""Embedding 测试：HashEmbedder 维度/归一化/确定性、工厂选择、probe。"""

from __future__ import annotations

import numpy as np

from docmem import embed
from docmem.config import Config


def test_hash_embedder_shape_and_normalized():
    e = embed.HashEmbedder(dimensions=1024)
    v = e.encode(["向量召回", "another text"])
    assert v.shape == (2, 1024)
    assert v.dtype == np.float32
    norms = np.linalg.norm(v, axis=1)
    assert np.allclose(norms, 1.0, atol=1e-5)


def test_hash_embedder_deterministic():
    e = embed.HashEmbedder()
    a = e.encode(["稳定输入"])
    b = e.encode(["稳定输入"])
    assert np.array_equal(a, b)


def test_hash_embedder_similarity_orders_correctly():
    e = embed.HashEmbedder()
    v = e.encode(["向量召回与去重", "向量召回与去重", "完全无关的句子内容"])
    same = float(v[0] @ v[1])
    diff = float(v[0] @ v[2])
    assert same > diff
    assert same == 1.0


def test_empty_input_returns_empty_matrix():
    e = embed.HashEmbedder(dimensions=1024)
    v = e.encode([])
    assert v.shape == (0, 1024)


def test_make_embedder_honors_hash_backend(monkeypatch):
    monkeypatch.setenv("DOCMEM_EMBED_BACKEND", "hash")
    e = embed.make_embedder(Config.default())
    assert isinstance(e, embed.HashEmbedder)
    assert e.dimensions == 1024


def test_make_embedder_default_selects_fastembed(monkeypatch):
    # 不设占位后端时应选真实 fastembed（仅构造，不 encode → 不触发下载）
    monkeypatch.delenv("DOCMEM_EMBED_BACKEND", raising=False)
    e = embed.make_embedder(Config.default())
    assert isinstance(e, embed.FastEmbedEmbedder)
    assert e.dimensions == 1024
    assert e._model_id == "intfloat/multilingual-e5-large"  # 短名映射
    assert e._model is None  # 懒加载，尚未加载模型


def test_make_embedder_sentence_transformers_provider(monkeypatch):
    # provider 切到 sentence_transformers + bge-m3，仅构造不加载（不触发 torch）
    monkeypatch.delenv("DOCMEM_EMBED_BACKEND", raising=False)
    cfg = Config.from_dict({"embedding": {"provider": "sentence_transformers", "model": "bge-m3"}})
    e = embed.make_embedder(cfg)
    assert isinstance(e, embed.SentenceTransformerEmbedder)
    assert e._model_id == "BAAI/bge-m3"
    assert e._model is None


def test_probe_reports_ok_for_hash():
    info = embed.probe(embed.HashEmbedder(dimensions=1024))
    assert info.ok is True
    assert info.dimensions == 1024
    assert "维度=1024" in info.detail
