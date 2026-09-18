import httpx

from app.config.settings import Settings
from app.llm.base import DisabledProvider, LLMProvider
from app.llm.ollama import OllamaProvider
from app.llm.vllm import VLLMProvider


def create_provider(settings: Settings, client: httpx.AsyncClient) -> LLMProvider:
    if settings.llm_provider == "disabled":
        return DisabledProvider()
    if settings.llm_model is None:
        raise ValueError("An explicit model is required")
    provider = OllamaProvider if settings.llm_provider == "ollama" else VLLMProvider
    origin = (
        settings.ollama_base_url if settings.llm_provider == "ollama" else settings.vllm_base_url
    )
    return provider(
        client,
        origin,
        settings.llm_model,
        settings.llm_timeout_seconds,
        settings.max_upstream_response_bytes,
        settings.max_output_tokens,
        settings.llm_api_key,
    )
