from base64 import urlsafe_b64decode
from binascii import Error as BinasciiError
from typing import Literal, Self
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError


def _pad_b64(value: str) -> str:
    return value + "=" * (-len(value) % 4)


def _is_salesforce_login_host(host: str) -> bool:
    """Only Salesforce-operated authorization hosts.

    Restricting this keeps a misconfiguration from pointing the authorization
    redirect — and the client secret used at the token endpoint — at a host an
    attacker controls.
    """
    return host in {
        "login.salesforce.com",
        "test.salesforce.com",
        "login.salesforce.mil",
        "test.salesforce.mil",
    } or host.endswith((".my.salesforce.com", ".my.salesforce.mil"))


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
    # One configured version for every client. Upgrading is a single change
    # here; see docs/salesforce-api.md for the upgrade procedure.
    salesforce_api_version: str = Field(default="66.0", pattern=r"^\d{2,3}\.0$")

    # --- Salesforce API budgets (Phase 3) ---------------------------------
    # Retries apply only to transient categories; see transport.RETRYABLE_STATUS.
    salesforce_max_retries: int = Field(default=2, ge=0, le=5)
    salesforce_retry_base_seconds: float = Field(default=0.5, gt=0, le=5)
    # Pagination ceilings. These exist to stop an accidental whole-org read:
    # reaching either one yields Coverage.PARTIAL with a stated limitation,
    # never a silently truncated "complete" result.
    salesforce_max_query_pages: int = Field(default=10, ge=1, le=200)
    salesforce_max_query_records: int = Field(default=5_000, ge=1, le=200_000)
    llm_provider: Literal["disabled", "ollama", "vllm"] = "disabled"
    llm_model: str | None = Field(default=None, min_length=1, max_length=200)
    ollama_base_url: str = "http://localhost:11434"
    vllm_base_url: str = "http://localhost:8001"
    llm_api_key: SecretStr | None = None
    database_url: SecretStr | None = None

    # --- Salesforce OAuth (Phase 2) ---------------------------------------
    # Client credentials belong to the server alone. They are never sent to the
    # extension, never logged, and never placed in model context.
    salesforce_client_id: str | None = Field(default=None, min_length=1, max_length=256)
    salesforce_client_secret: SecretStr | None = None
    salesforce_redirect_uri: str | None = Field(default=None, min_length=1, max_length=512)
    salesforce_login_base_url: str = "https://login.salesforce.com"
    salesforce_scopes: str = "api refresh_token"
    oauth_state_ttl_seconds: int = Field(default=600, ge=60, le=1800)
    # 32 bytes, base64url-encoded: the data-encryption key for the token vault.
    token_encryption_key: SecretStr | None = None

    @field_validator("salesforce_login_base_url")
    @classmethod
    def validate_login_host(cls, value: str) -> str:
        url = urlsplit(value)
        host = url.hostname or ""
        if (
            url.scheme != "https"
            or url.username
            or url.password
            or url.query
            or url.fragment
            or url.path not in {"", "/"}
            or url.port not in {None, 443}
            or not _is_salesforce_login_host(host)
        ):
            raise ValueError("Use an official Salesforce login or My Domain HTTPS origin")
        return value.rstrip("/")

    @field_validator("salesforce_redirect_uri")
    @classmethod
    def validate_redirect(cls, value: str | None) -> str | None:
        """The redirect target is server-owned and fixed.

        Salesforce matches it exactly against the External Client App
        configuration; accepting a client-supplied redirect would turn the
        callback into an open redirect and leak authorization codes.
        """
        if value is None:
            return None
        url = urlsplit(value)
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password:
            raise ValueError("Redirect URI must be an absolute HTTP(S) URL without credentials")
        if url.scheme == "http" and url.hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Only loopback may use http; every other redirect must use https")
        if url.fragment:
            raise ValueError("Redirect URI must not contain a fragment")
        return value

    @field_validator("token_encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr | None) -> SecretStr | None:
        if value is None:
            return None
        try:
            material = urlsafe_b64decode(_pad_b64(value.get_secret_value()))
        except (ValueError, BinasciiError):
            raise ValueError("Token encryption key must be base64url-encoded") from None
        if len(material) != 32:
            raise ValueError("Token encryption key must decode to exactly 32 bytes")
        return value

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
