from typing import Literal

from pydantic import Field

from app.common.models import StrictModel


class ChatMessage(StrictModel):
    role: Literal["system", "user", "assistant"]
    content: str = Field(max_length=131_072, repr=False)


class LLMCapabilities(StrictModel):
    provider: Literal["disabled", "ollama", "vllm"]
    model: str | None
    chat: bool = True
    streaming: Literal[False] = False
    structured_output: Literal[False] = False
    tool_calling: Literal[False] = False


class LLMResponse(StrictModel):
    text: str = Field(max_length=131_072, repr=False)
    verified: Literal[False] = False
