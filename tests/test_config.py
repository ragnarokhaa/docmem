"""配置层测试：默认值、深度覆盖、凭据方案、用户 config 加载。"""

from __future__ import annotations

import pytest

from docmem.config import Config
from docmem.errors import ConfigError


def test_defaults_match_spec():
    cfg = Config.default()
    assert cfg.llm.provider == "anthropic"
    assert cfg.llm.base_url == "https://api.aicodemirror.com/api/claudecode"
    assert cfg.llm.model == "claude-sonnet-4-6"
    assert cfg.embedding.provider == "fastembed"
    assert cfg.embedding.model == "multilingual-e5-large"
    assert cfg.embedding.dimensions == 1024
    assert cfg.profile.memory_char_limit == 2200
    assert cfg.profile.user_char_limit == 1375
    assert cfg.recall.rrf_k == 60
    # 偏离 spec §7 的 0.92：按真实默认 embedding(e5) 的 cos 分布标定为 0.96，
    # 否则「同主题异值」(cos≈0.95) 会被误判为重复。conflict_cosine_low 同理为 e5 标定。
    assert cfg.governance.dedup_cosine == pytest.approx(0.96)
    assert cfg.governance.conflict_cosine_low == pytest.approx(0.90)


def test_deep_merge_only_overrides_given_keys():
    cfg = Config.from_dict(
        {"llm": {"model": "claude-opus-4-8"}, "recall": {"max_results": 9}}
    )
    # 覆盖生效
    assert cfg.llm.model == "claude-opus-4-8"
    assert cfg.recall.max_results == 9
    # 同节未指定字段保留默认
    assert cfg.llm.base_url == "https://api.aicodemirror.com/api/claudecode"
    assert cfg.recall.rrf_k == 60
    # 其它节保留默认
    assert cfg.embedding.dimensions == 1024


def test_credential_scheme_api_key(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-xxx")
    cred = Config.default().resolve_credential()
    assert cred is not None
    assert cred.scheme == "api_key"
    assert cred.source_env == "ANTHROPIC_API_KEY"
    assert cred.value == "sk-xxx"


def test_credential_scheme_auth_token(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "bearer-yyy")
    cred = Config.default().resolve_credential()
    assert cred is not None
    assert cred.scheme == "auth_token"
    assert cred.source_env == "ANTHROPIC_AUTH_TOKEN"


def test_credential_api_key_wins_when_both_set(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-xxx")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "bearer-yyy")
    cred = Config.default().resolve_credential()
    assert cred is not None
    assert cred.source_env == "ANTHROPIC_API_KEY"
    assert cred.scheme == "api_key"


def test_require_credential_raises_when_missing(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    with pytest.raises(ConfigError):
        Config.default().require_credential()


def test_load_merges_user_config(home):
    home.ensure_dirs()
    home.config_file.write_text("llm:\n  model: claude-haiku-4-5\n", encoding="utf-8")
    cfg = Config.load(home)
    assert cfg.llm.model == "claude-haiku-4-5"
    # 未覆盖字段仍是默认
    assert cfg.llm.base_url == "https://api.aicodemirror.com/api/claudecode"
    assert cfg.embedding.dimensions == 1024
