from typing import Literal
from uuid import uuid4

from pydantic import Field, JsonValue

from app.common.models import StrictModel


class ToolCall(StrictModel):
    call_id: str = Field(default_factory=lambda: uuid4().hex, max_length=64)
    name: str = Field(pattern=r"^[a-z][a-z0-9_]{0,63}$")
    arguments: dict[str, JsonValue] = Field(default_factory=dict, max_length=20, repr=False)


class ToolSpec(StrictModel):
    name: str
    description: str
    parameters: dict[str, JsonValue]


class ChatMessage(StrictModel):
    role: Literal["system", "user", "assistant", "tool"]
    content: str = Field(default="", max_length=131_072, repr=False)
    tool_calls: tuple[ToolCall, ...] = Field(default=(), max_length=8)
    tool_name: str | None = None
    tool_call_id: str | None = None


class LLMCapabilities(StrictModel):
    provider: Literal["disabled", "ollama", "vllm"]
    model: str | None
    chat: bool = True
    streaming: Literal[False] = False
    structured_output: Literal[False] = False
    tool_calling: bool = False


class LLMResponse(StrictModel):
    text: str = Field(default="", max_length=131_072, repr=False)
    tool_calls: tuple[ToolCall, ...] = Field(default=(), max_length=8)
    verified: Literal[False] = False


class ModelStatus(StrictModel):
    reachable: bool = False
    available: bool = False
    loaded: bool = False
    model: str | None = None
    fallback_used: bool = False
    tool_calling: Literal["unavailable", "unsupported", "advertised", "passed", "failed"] = (
        "unavailable"
    )
