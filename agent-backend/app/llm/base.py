from typing import Protocol

from app.common.errors import LLMUnavailableError
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse


class LLMProvider(Protocol):
    @property
    def capabilities(self) -> LLMCapabilities: ...

    async def chat(self, messages: tuple[ChatMessage, ...]) -> LLMResponse: ...

    async def ready(self) -> bool: ...


class DisabledProvider:
    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="disabled", model=None, chat=False)

    async def chat(self, messages: tuple[ChatMessage, ...]) -> LLMResponse:
        raise LLMUnavailableError()

    async def ready(self) -> bool:
        return False
