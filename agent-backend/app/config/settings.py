from typing import Literal, Self
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="AGENT_",
        env_file=".env",
        extra="forbid",
        frozen=True,
        env_ignore_empty=True,
        hide_input_in_errors=True,
    )

    environment: Literal["development", "test", "production"] = "development"
    auth_mode: Literal["disabled", "development"] = "disabled"
    dev_bearer_token: SecretStr | None = None
    dev_tenant_id: UUID | None = None
    dev_user_id: UUID | None = None
    request_timeout_seconds: float = Field(default=30, gt=0, le=120)
    salesforce_timeout_seconds: float = Field(default=10, gt=0, le=60)
    llm_timeout_seconds: float = Field(default=20, gt=0, le=120)
    max_agent_iterations: int = Field(default=3, ge=1, le=20)
    max_tool_calls: int = Field(default=5, ge=1, le=30)
    max_context_bytes: int = Field(default=16_384, ge=256, le=131_072)
    max_evidence_items: int = Field(default=20, ge=1, le=100)
    max_request_body_bytes: int = Field(default=32_768, ge=256, le=1_048_576)
    max_upstream_response_bytes: int = Field(default=262_144, ge=1024, le=1_048_576)
    max_concurrent_requests: int = Field(default=16, ge=1, le=256)
    max_output_tokens: int = Field(default=512, ge=1, le=4096)
    salesforce_api_version: str = Field(default="66.0", pattern=r"^\d{2,3}\.0$")
    llm_provider: Literal["disabled", "ollama", "vllm"] = "disabled"
    llm_model: str | None = Field(default=None, min_length=1, max_length=200)
    ollama_base_url: str = "http://localhost:11434"
    vllm_base_url: str = "http://localhost:8001"
    llm_api_key: SecretStr | None = None
    database_url: SecretStr | None = None

    @field_validator("ollama_base_url", "vllm_base_url")
    @classmethod
    def validate_endpoint(cls, value: str) -> str:
        url = urlsplit(value)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
            or url.path not in {"", "/"}
        ):
            raise ValueError("Provider endpoint must be an HTTP(S) origin without credentials")
        return value.rstrip("/")

    @field_validator("database_url")
    @classmethod
    def validate_database(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None:
            try:
                driver = make_url(value.get_secret_value()).drivername
            except (ValueError, ArgumentError):
                raise ValueError("Invalid database URL") from None
            if driver not in {"postgresql+asyncpg", "sqlite+aiosqlite"}:
                raise ValueError("Use postgresql+asyncpg or sqlite+aiosqlite")
        return value

    @model_validator(mode="after")
    def validate_configuration(self) -> Self:
        if self.auth_mode == "development":
            if self.environment == "production":
                raise ValueError("Development authentication is forbidden in production")
            if not self.dev_bearer_token or len(self.dev_bearer_token.get_secret_value()) < 32:
                raise ValueError(
                    "Development authentication requires a token of at least 32 characters"
                )
            if self.dev_tenant_id is None or self.dev_user_id is None:
                raise ValueError("Development authentication requires server-configured identity")
        if self.llm_provider != "disabled" and not self.llm_model:
            raise ValueError("Select an explicit model when enabling an LLM provider")
        if self.environment == "production" and self.database_url:
            if not self.database_url.get_secret_value().startswith("postgresql+asyncpg://"):
                raise ValueError("Production persistence requires PostgreSQL")
        return self
