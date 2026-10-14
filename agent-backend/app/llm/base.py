from typing import Protocol

from app.common.errors import LLMUnavailableError
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse, ModelStatus, ToolSpec


class LLMProvider(Protocol):
    @property
    def capabilities(self) -> LLMCapabilities: ...
    async def chat(
        self, messages: tuple[ChatMessage, ...], *, max_tokens: int | None = None
    ) -> LLMResponse: ...
    async def ready(self) -> bool: ...
    async def diagnostics(self) -> ModelStatus: ...
    async def agent_chat(
        self,
        messages: tuple[ChatMessage, ...],
        tools: tuple[ToolSpec, ...],
        model: str,
        *,
        final: bool = False,
    ) -> LLMResponse: ...


class DisabledProvider:
    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="disabled", model=None, chat=False)

    async def chat(
        self, messages: tuple[ChatMessage, ...], *, max_tokens: int | None = None
    ) -> LLMResponse:
        raise LLMUnavailableError()

    async def ready(self) -> bool:
        return False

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
