import asyncio
from abc import ABC, abstractmethod
from typing import Literal

import httpx
from pydantic import JsonValue, SecretStr, ValidationError

from app.common.errors import LLMTimeoutError, LLMUnavailableError, ResourceLimitError
from app.common.http import bounded_json
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse, ModelStatus, ToolSpec


class HTTPProvider(ABC):
    def __init__(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        model: str,
        timeout: float,
        max_response_bytes: int,
        max_output_tokens: int,
        api_key: SecretStr | None = None,
    ) -> None:
        self._client = client
        self._base_url = base_url
        self._model = model
        self._timeout = timeout
        self._max_response_bytes = max_response_bytes
        self._max_output_tokens = max_output_tokens
        self._api_key = api_key

    @property
    @abstractmethod
    def capabilities(self) -> LLMCapabilities: ...

    @abstractmethod
    async def chat(
        self, messages: tuple[ChatMessage, ...], *, max_tokens: int | None = None
    ) -> LLMResponse: ...

    @abstractmethod
    async def ready(self) -> bool: ...

    async def diagnostics(self) -> ModelStatus:
        return ModelStatus()

    async def agent_chat(
        self,
        messages: tuple[ChatMessage, ...],
        tools: tuple[ToolSpec, ...],
        model: str,
        *,
        final: bool = False,
    ) -> LLMResponse:
        raise LLMUnavailableError()

    async def _request(
        self,
        method: Literal["GET", "POST"],
        path: str,
        payload: dict[str, JsonValue] | None = None,
        *,
        probe: bool = False,
    ) -> dict[str, JsonValue]:
        headers = (
            {"Authorization": "Bearer " + self._api_key.get_secret_value()} if self._api_key else {}
        )
        timeout = min(self._timeout, 2) if probe else self._timeout
        try:
            async with asyncio.timeout(timeout):
                value = await bounded_json(
                    self._client,
                    method,
                    self._base_url + path,
                    headers=headers,
                    payload=payload,
                    io_timeout=timeout,
                    max_bytes=self._max_response_bytes,
                )
            if not isinstance(value, dict):
                raise LLMUnavailableError()
            return value
        except (TimeoutError, httpx.TimeoutException):
            raise LLMTimeoutError() from None
        except (httpx.HTTPError, ValueError, ValidationError, ResourceLimitError):
            raise LLMUnavailableError() from None

    def _messages(self, messages: tuple[ChatMessage, ...]) -> list[JsonValue]:
        return [{"role": item.role, "content": item.content} for item in messages]
