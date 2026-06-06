"""共享夹具与全局测试隔离。

不变量：测试**绝不**联网、**绝不**下载 embedding 模型、**绝不**触碰真实记忆库。
"""

from __future__ import annotations

import pytest

from docmem.paths import MemoryPaths


@pytest.fixture(autouse=True)
def _isolate_env(monkeypatch, tmp_path):
    # 1) 不加载 .env，杜绝真实密钥/真实 base_url 渗入测试
    monkeypatch.setattr("docmem.cli._load_dotenv", lambda: None)
    # 2) 清除可能存在的真实密钥
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    # 3) 默认用占位向量后端，杜绝 2GB 模型下载
    monkeypatch.setenv("DOCMEM_EMBED_BACKEND", "hash")
    # 4) 记忆库默认指向临时目录（个别测试用 --home / home 夹具覆盖）
    monkeypatch.setenv("DOCMEM_HOME", str(tmp_path / "_default_home"))


@pytest.fixture
def home(tmp_path) -> MemoryPaths:
    """一个未初始化的临时记忆库路径。"""
    return MemoryPaths.resolve(str(tmp_path / "mem"))


@pytest.fixture
def initialized(home) -> MemoryPaths:
    """已 init 的临时记忆库。"""
    from docmem import store

    store.init_memory(home)
    return home
