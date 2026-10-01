import asyncio
import json

import httpx
import pytest

from app.common.errors import LLMTimeoutError, LLMUnavailableError
from app.config.settings import Settings
from app.llm.base import DisabledProvider
from app.llm.factory import create_provider
from app.llm.models import ChatMessage
from app.llm.ollama import OllamaProvider
from app.llm.vllm import VLLMProvider


@pytest.mark.parametrize(
    "provider_type,path,payload",
    [
        (
            OllamaProvider,
            "/api/chat",
            {"message": {"content": "unverified explanation"}, "done": True},
        ),
        (
            VLLMProvider,
            "/v1/chat/completions",
            {"choices": [{"message": {"content": "unverified explanation"}}]},
        ),
    ],
)
async def test_provider_wire_contract(provider_type, path, payload):
    def handle(request):
        assert request.method == "POST" and request.url.path == path
        body = json.loads(request.content)
        assert body["model"] == "test-model" and body["stream"] is False
        assert body["messages"][0]["role"] == "system"
        return httpx.Response(200, json=payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        provider = provider_type(client, "http://localhost", "test-model", 1, 4096, 64)
        result = await provider.chat((ChatMessage(role="system", content="test policy"),))
        assert result.text == "unverified explanation" and result.verified is False
        assert provider.capabilities.tool_calling is (provider_type is OllamaProvider)
        assert not provider.capabilities.streaming


@pytest.mark.parametrize("provider_type", [OllamaProvider, VLLMProvider])
@pytest.mark.parametrize(
    "mode", ["timeout", "unavailable", "invalid_json", "redirect", "oversize", "bad_schema"]
)
async def test_provider_failure_modes(provider_type, mode):
    def handle(request):
        if mode == "timeout":
            raise httpx.ReadTimeout("private-token")
        if mode == "unavailable":
            return httpx.Response(503, text="private-token")
        if mode == "invalid_json":
            return httpx.Response(200, text="private-token")
        if mode == "redirect":
            return httpx.Response(302, headers={"Location": "http://evil.example"})
        if mode == "oversize":
            return httpx.Response(200, content=b"x" * 5000)
        return httpx.Response(200, json={"unexpected": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        provider = provider_type(client, "http://localhost", "test-model", 1, 4096, 64)
        error = LLMTimeoutError if mode == "timeout" else LLMUnavailableError
        with pytest.raises(error):
            await provider.chat((ChatMessage(role="user", content="q"),))
        assert not await provider.ready()


async def test_cancellation_propagates():
    async def handle(request):
        raise asyncio.CancelledError()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        provider = OllamaProvider(client, "http://localhost", "test-model", 1, 4096, 64)
        with pytest.raises(asyncio.CancelledError):
            await provider.chat((ChatMessage(role="user", content="q"),))


@pytest.mark.parametrize(
    "kind,path,payload",
    [
        ("ollama", "/api/tags", {"models": [{"name": "test-model:latest"}]}),
        ("vllm", "/v1/models", {"data": [{"id": "test-model"}]}),
    ],
)
async def test_readiness_matches_explicit_model(kind, path, payload):
    def handle(request):
        if kind == "ollama" and request.url.path == "/api/show":
            return httpx.Response(200, json={"capabilities": ["tools"]})
        if kind == "ollama" and request.url.path == "/api/ps":
            return httpx.Response(200, json={"models": []})
        assert request.method == "GET" and request.url.path == path
        return httpx.Response(200, json=payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        settings = Settings(_env_file=None, llm_provider=kind, llm_model="test-model")
        provider = create_provider(settings, client)
        assert await provider.ready()


async def test_disabled_provider_makes_no_network_calls():
    provider = DisabledProvider()
    assert not await provider.ready() and not provider.capabilities.chat
    with pytest.raises(LLMUnavailableError):
        await provider.chat(())


@pytest.mark.parametrize(
    "provider_type,payload",
    [
        (
            OllamaProvider,
            {"done": True, "message": {"content": "", "tool_calls": [{"name": "delete"}]}},
        ),
        (
            VLLMProvider,
            {"choices": [{"message": {"content": "", "tool_calls": [{"name": "delete"}]}}]},
        ),
    ],
)
async def test_model_tool_calls_cannot_execute(provider_type, payload):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=payload)),
    ) as client:
        provider = provider_type(client, "http://localhost", "test-model", 1, 4096, 64)
        with pytest.raises(LLMUnavailableError):
            await provider.chat((ChatMessage(role="user", content="q"),))


async def test_ollama_warm_up_loads_the_model_with_keep_alive_and_never_raises():
    import json as _json

    import httpx as _httpx

    from app.llm.ollama import OllamaProvider

    seen: list[dict[str, object]] = []

    def handle(request: _httpx.Request) -> _httpx.Response:
        seen.append({"path": request.url.path, **_json.loads(request.content)})
        return _httpx.Response(200, json={"model": "m", "done": True})

    async with _httpx.AsyncClient(transport=_httpx.MockTransport(handle)) as client:
        provider = OllamaProvider(client, "http://ollama.test", "m", 2, 65536, 64)
        provider.keep_alive = "45m"
        await provider.warm()
    assert seen == [
        {
            "path": "/api/chat",
            "model": "m",
            "messages": [],
            "stream": False,
            "think": False,
            "keep_alive": "45m",
            # Same runner options as real requests, so the first question does not reload.
            "options": {"num_ctx": provider.context_tokens, "temperature": 0},
        }
    ]

    def down(request: _httpx.Request) -> _httpx.Response:
        raise _httpx.ConnectError("offline", request=request)

    async with _httpx.AsyncClient(transport=_httpx.MockTransport(down)) as client:
        await OllamaProvider(client, "http://ollama.test", "m", 2, 65536, 64).warm()
