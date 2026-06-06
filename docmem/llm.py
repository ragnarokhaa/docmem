"""云端 LLM 客户端：anthropic SDK 指向 AICodeMirror（Anthropic Messages API 兼容）。

密钥只从环境变量读取（``ANTHROPIC_API_KEY`` / ``ANTHROPIC_AUTH_TOKEN``），
按变量名选择鉴权头（x-api-key 或 Bearer）。base_url 由配置强制指向 mirror，
覆盖 SDK 默认与 ``ANTHROPIC_BASE_URL``。
"""

from __future__ import annotations

from dataclasses import dataclass

import anthropic

from .config import Config, Credential
from .errors import LLMError


def _build_client(base_url: str, cred: Credential, timeout: float) -> anthropic.Anthropic:
    """按凭据方案构造 anthropic 客户端。"""
    kwargs: dict[str, object] = {"base_url": base_url, "timeout": timeout}
    if cred.scheme == "auth_token":
        kwargs["auth_token"] = cred.value
    else:
        kwargs["api_key"] = cred.value
    return anthropic.Anthropic(**kwargs)


def _extract_text(message: anthropic.types.Message) -> str:
    """拼接 Message 里的所有文本块。"""
    parts = [
        block.text
        for block in message.content
        if getattr(block, "type", None) == "text"
    ]
    return "".join(parts)


class LLMClient:
    """对 anthropic Messages API 的轻封装，供后续管线（抽取/摘要/蒸馏）调用。"""

    def __init__(self, config: Config):
        self.config = config
        cred = config.require_credential()  # 缺密钥即抛 ConfigError
        self.model = config.llm.model
        self._client = _build_client(config.llm.base_url, cred, config.llm.timeout)

    def complete(
        self,
        prompt: str,
        *,
        system: str | None = None,
        max_tokens: int | None = None,
        temperature: float | None = None,
        prefill: str | None = None,
    ) -> str:
        """单轮生成，返回纯文本。

        ``prefill`` 给定时作为 assistant 预填消息强制续写（如 ``"["`` 强制 JSON 开头），
        返回值会把 prefill 拼回开头，得到完整文本。
        """
        messages: list[dict[str, object]] = [{"role": "user", "content": prompt}]
        if prefill:
            messages.append({"role": "assistant", "content": prefill})
        kwargs: dict[str, object] = {
            "model": self.model,
            "max_tokens": max_tokens or self.config.llm.max_tokens,
            "messages": messages,
        }
        if system:
            kwargs["system"] = system
        if temperature is not None:
            kwargs["temperature"] = temperature
        try:
            message = self._client.messages.create(**kwargs)
        except anthropic.APIError as e:
            raise LLMError(f"LLM 调用失败：{type(e).__name__}: {e}") from e
        text = _extract_text(message)
        return (prefill + text) if prefill else text


@dataclass
class LLMInfo:
    """doctor 用的连通性探测结果（不抛异常，错误进 detail）。"""

    provider: str
    base_url: str
    model: str
    key_present: bool
    key_source: str | None       # 命中的环境变量名（绝不含密钥值）
    key_scheme: str | None       # api_key | auth_token
    reachable: bool
    model_served: str | None     # 服务端实际返回的 model（mirror 可能改写）
    detail: str


def probe(config: Config) -> LLMInfo:
    """探测云端 LLM 连通性与模型；任何失败都收进 LLMInfo，不抛异常。"""
    llm = config.llm
    cred = config.resolve_credential()
    if cred is None:
        return LLMInfo(
            provider=llm.provider,
            base_url=llm.base_url,
            model=llm.model,
            key_present=False,
            key_source=None,
            key_scheme=None,
            reachable=False,
            model_served=None,
            detail="未设置密钥环境变量：" + " / ".join(config.api_key_env_candidates()),
        )
    try:
        client = _build_client(llm.base_url, cred, llm.timeout)
        message = client.messages.create(
            model=llm.model,
            max_tokens=8,
            messages=[{"role": "user", "content": "ping"}],
        )
        served = getattr(message, "model", None)
        text = _extract_text(message).strip()
        return LLMInfo(
            provider=llm.provider,
            base_url=llm.base_url,
            model=llm.model,
            key_present=True,
            key_source=cred.source_env,
            key_scheme=cred.scheme,
            reachable=True,
            model_served=served,
            detail=text[:80] or "(连通，空文本响应)",
        )
    except Exception as e:  # 探测绝不抛
        return LLMInfo(
            provider=llm.provider,
            base_url=llm.base_url,
            model=llm.model,
            key_present=True,
            key_source=cred.source_env,
            key_scheme=cred.scheme,
            reachable=False,
            model_served=None,
            detail=f"{type(e).__name__}: {e}",
        )


__all__ = ["LLMClient", "LLMInfo", "probe"]
