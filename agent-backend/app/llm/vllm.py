from app.common.errors import LLMUnavailableError
from app.llm.http_provider import HTTPProvider
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse


class VLLMProvider(HTTPProvider):
    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="vllm", model=self._model)

    async def chat(
        self, messages: tuple[ChatMessage, ...], *, max_tokens: int | None = None
    ) -> LLMResponse:
        data = await self._request(
            "POST",
            "/v1/chat/completions",
            {
                "model": self._model,
                "messages": self._messages(messages),
                "stream": False,
                "max_tokens": min(max_tokens or self._max_output_tokens, self._max_output_tokens),
            },
        )
        choices = data.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            raise LLMUnavailableError()
        message = choices[0].get("message")
        if (
            not isinstance(message, dict)
            or not isinstance(message.get("content"), str)
            or message.get("tool_calls")
            or message.get("function_call")
        ):
            raise LLMUnavailableError()
        return LLMResponse(text=str(message["content"]))

    async def ready(self) -> bool:
        try:
            data = await self._request("GET", "/v1/models", probe=True)
            models = data.get("data")
            return isinstance(models, list) and any(
                isinstance(item, dict) and item.get("id") == self._model for item in models
            )
        except LLMUnavailableError:
            return False
