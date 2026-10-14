import re
from time import monotonic

from pydantic import JsonValue, ValidationError

from app.common.errors import ApplicationError, LLMUnavailableError
from app.llm.http_provider import HTTPProvider
from app.llm.models import (
    ChatMessage,
    LLMCapabilities,
    LLMResponse,
    ModelStatus,
    ToolCall,
    ToolSpec,
)


class OllamaProvider(HTTPProvider):
    fallback_model: str | None = None
    context_tokens: int = 4096
    think: bool = False
    # Keep the model resident between questions; a reload costs seconds on CPU.
    keep_alive: str = "30m"
    # Diagnostics are polled by the UI. Reuse a fresh result, and keep the last
    # good one while a CPU-bound generation makes the probe endpoints slow.
    diagnostics_ttl_seconds: float = 15.0
    busy_grace_seconds: float = 180.0
    _last_good: ModelStatus | None = None
    _last_good_at: float = 0.0

    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="ollama", model=self._model, tool_calling=True)

    async def chat(
        self, messages: tuple[ChatMessage, ...], *, max_tokens: int | None = None
    ) -> LLMResponse:
        response = await self.agent_chat(messages, (), self._model, max_tokens=max_tokens)
        if response.tool_calls:
            raise LLMUnavailableError()
        return response

    async def agent_chat(
        self,
        messages: tuple[ChatMessage, ...],
        tools: tuple[ToolSpec, ...],
        model: str,
        *,
        final: bool = False,
        max_tokens: int | None = None,
    ) -> LLMResponse:
        if model not in {self._model, self.fallback_model}:
            raise LLMUnavailableError()
        wire: list[JsonValue] = []
        for message in messages:
            item: dict[str, JsonValue] = {"role": message.role, "content": message.content}
            if message.tool_calls:
                item["tool_calls"] = [
                    {"function": {"name": call.name, "arguments": call.arguments}}
                    for call in message.tool_calls
                ]
            if message.tool_name:
                item["tool_name"] = message.tool_name
            wire.append(item)
        payload: dict[str, JsonValue] = {
            "model": model,
            "messages": wire,
            "stream": False,
            "think": self.think,
            "keep_alive": self.keep_alive,
            "options": {
                "num_predict": min(max_tokens or self._max_output_tokens, self._max_output_tokens),
                "num_ctx": self.context_tokens,
                "temperature": 0,
            },
        }
        if final:
            payload["format"] = {
                "type": "object",
                "properties": {
                    "answer": {"type": "string"},
                    "evidence_ids": {"type": "array", "items": {"type": "string"}},
                    "clarification": {"type": "boolean"},
                },
                "required": ["answer", "evidence_ids", "clarification"],
                "additionalProperties": False,
            }
        if tools:
            payload["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters,
                    },
                }
                for tool in tools
            ]
        return self.parse(await self._request("POST", "/api/chat", payload))

    @staticmethod
    def parse(data: dict[str, JsonValue]) -> LLMResponse:
        message = data.get("message")
        if not isinstance(message, dict) or data.get("done") is not True:
            raise LLMUnavailableError()
        if message.get("role", "assistant") != "assistant":
            raise LLMUnavailableError()
        content, calls = message.get("content", ""), message.get("tool_calls", [])
        if not isinstance(content, str) or not isinstance(calls, list) or len(calls) > 8:
            raise LLMUnavailableError()
        # Some Qwen3 GGUF templates emit a complete thinking block or a
        # dangling closing marker even when Ollama receives think=false. Strip
        # only tagged private reasoning; reject an unclosed opening tag.
        content = re.sub(
            r"<think(?:\s[^>]*)?>.*?</think\s*>", "", content, flags=re.IGNORECASE | re.DOTALL
        )
        if re.search(r"<think(?:\s|>)", content, flags=re.IGNORECASE):
            raise LLMUnavailableError()
        content = re.sub(r"</think\s*>", "", content, flags=re.IGNORECASE).strip()
        parsed: list[ToolCall] = []
        for call in calls:
            function = call.get("function") if isinstance(call, dict) else None
            if not isinstance(function, dict) or not isinstance(function.get("arguments"), dict):
                raise LLMUnavailableError()
            try:
                parsed.append(
                    ToolCall.model_validate(
                        {
                            "name": function.get("name"),
                            "arguments": function["arguments"],
                        },
                        strict=True,
                    )
                )
            except ValidationError:
                raise LLMUnavailableError() from None
        try:
            return LLMResponse(text=content, tool_calls=tuple(parsed))
        except ValidationError:
            raise LLMUnavailableError() from None

    async def warm(self) -> None:
        """Load the model in the background so the first question avoids a cold start.

        An empty chat request makes Ollama load the model with our keep_alive.
        Best effort: a failure only means the first question pays the load.
        """
        try:
            await self._request(
                "POST",
                "/api/chat",
                # Empty messages load the model. Runner options must match real
                # requests, or Ollama reloads the model on the first question.
                {
                    "model": self._model,
                    "messages": [],
                    "stream": False,
                    "think": self.think,
                    "keep_alive": self.keep_alive,
                    "options": {"num_ctx": self.context_tokens, "temperature": 0},
                },
            )
        except ApplicationError:
            pass

    async def ready(self) -> bool:
        return (await self.diagnostics()).available

    async def diagnostics(self) -> ModelStatus:
        now = monotonic()
        if self._last_good and now - self._last_good_at < self.diagnostics_ttl_seconds:
            return self._last_good
        status = await self._probe()
        if status.available and status.tool_calling != "unsupported":
            self._last_good, self._last_good_at = status, now
            return status
        if self._last_good and now - self._last_good_at < self.busy_grace_seconds:
            # A probe that times out while the model is generating is not an
            # outage; an explicit "model missing" answer from Ollama is.
            if not status.reachable or (status.available and status.model == self._last_good.model):
                return self._last_good
        return status

    async def _probe(self) -> ModelStatus:
        try:
            data = await self._request("GET", "/api/tags", probe=True)
        except LLMUnavailableError:
            return ModelStatus()
        models = data.get("models")
        names = (
            {
                str(item["name"])
                for item in models
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            }
            if isinstance(models, list)
            else set()
        )
        selected = next(
            (
                name
                for name in (self._model, self.fallback_model)
                if name and (name in names or name + ":latest" in names)
            ),
            None,
        )
        if not selected:
            return ModelStatus(reachable=True)
        loaded = False
        advertised = False
        try:
            show = await self._request("POST", "/api/show", {"model": selected}, probe=True)
            capabilities = show.get("capabilities", [])
            advertised = isinstance(capabilities, list) and "tools" in capabilities
            running = (await self._request("GET", "/api/ps", probe=True)).get("models", [])
            loaded = isinstance(running, list) and any(
                isinstance(item, dict) and item.get("name") in {selected, selected + ":latest"}
                for item in running
                if isinstance(item, dict) and isinstance(item.get("name"), str)
            )
        except LLMUnavailableError:
            pass
        return ModelStatus(
            reachable=True,
            available=True,
            loaded=loaded,
            model=selected,
            fallback_used=selected != self._model,
            tool_calling="advertised" if advertised else "unsupported",
        )
