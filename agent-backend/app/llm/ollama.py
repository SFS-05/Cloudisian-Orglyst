from app.common.errors import LLMUnavailableError
from app.llm.http_provider import HTTPProvider
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse


class OllamaProvider(HTTPProvider):
    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="ollama", model=self._model)

    async def chat(self, messages: tuple[ChatMessage, ...]) -> LLMResponse:
        data = await self._request(
            "POST",
            "/api/chat",
            {
                "model": self._model,
                "messages": self._messages(messages),
                "stream": False,
                "options": {"num_predict": self._max_output_tokens},
            },
        )
        message = data.get("message")
        if (
            not isinstance(message, dict)
            or not isinstance(message.get("content"), str)
            or message.get("tool_calls")
            or data.get("done") is not True
        ):
            raise LLMUnavailableError()
        return LLMResponse(text=str(message["content"]))

    async def ready(self) -> bool:
        try:
            data = await self._request("GET", "/api/tags", probe=True)
            models = data.get("models")
            names = {self._model, self._model + ":latest"}
            return isinstance(models, list) and any(
                isinstance(item, dict) and item.get("name") in names
                for item in models
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            )
        except LLMUnavailableError:
            return False
