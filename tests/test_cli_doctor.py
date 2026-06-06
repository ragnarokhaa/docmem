"""CLI 测试：init 建库、doctor 各分支、且 doctor 绝不泄露密钥值。"""

from __future__ import annotations

from types import SimpleNamespace

from docmem.cli import main


def test_init_command_builds_store(home, capsys):
    rc = main(["init", "--home", str(home.home)])
    assert rc == 0
    assert home.db_file.exists()
    assert home.config_file.exists()
    out = capsys.readouterr().out
    assert "docmem init" in out
    assert "schema 版本 v1" in out


def test_doctor_offline_passes_on_initialized(initialized, capsys):
    rc = main(["doctor", "--home", str(initialized.home), "--no-llm", "--no-embed"])
    out = capsys.readouterr().out
    assert "schema 完整" in out
    assert "全部检查通过" in out
    assert rc == 0


def test_doctor_fails_when_uninitialized(home, capsys):
    rc = main(["doctor", "--home", str(home.home), "--no-llm", "--no-embed"])
    out = capsys.readouterr().out
    assert "state.db 不存在" in out
    assert rc == 1


def test_doctor_embedding_probe_with_hash_backend(initialized, capsys):
    # autouse 夹具已设 DOCMEM_EMBED_BACKEND=hash → 不下载模型
    rc = main(["doctor", "--home", str(initialized.home), "--no-llm"])
    out = capsys.readouterr().out
    assert "HashEmbedder" in out
    assert "本地向量化" in out
    assert rc == 0


class _FakeMessages:
    def create(self, **kwargs):
        # 模拟 Anthropic Message：含一个 text 块 + 服务端 model
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text="pong")],
            model="served-by-mirror",
        )


class _FakeAnthropic:
    def __init__(self, **kwargs):
        # 记录构造参数，但绝不在任何输出中暴露
        self.kwargs = kwargs
        self.messages = _FakeMessages()


def test_doctor_connects_llm_without_leaking_key(initialized, monkeypatch, capsys):
    secret = "sk-SECRET-SENTINEL-DO-NOT-LEAK-123456"
    monkeypatch.setenv("ANTHROPIC_API_KEY", secret)
    monkeypatch.setattr("anthropic.Anthropic", _FakeAnthropic)

    rc = main(["doctor", "--home", str(initialized.home), "--no-embed"])
    out = capsys.readouterr().out

    # 连通且打印服务端模型
    assert "served-by-mirror" in out
    assert "pong" in out
    # 打印密钥来源（变量名）与方案，但绝不打印密钥值
    assert "ANTHROPIC_API_KEY" in out
    assert "api_key" in out
    assert secret not in out
    assert rc == 0
