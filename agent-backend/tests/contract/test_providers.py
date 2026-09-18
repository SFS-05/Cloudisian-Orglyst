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
        assert not provider.capabilities.tool_calling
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
