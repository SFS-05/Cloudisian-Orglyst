import re
from base64 import urlsafe_b64decode
from binascii import Error as BinasciiError
from pathlib import Path
from typing import Literal, Self
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator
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


def _login_origin(value: str) -> str:
    """An official Salesforce login or My Domain HTTPS origin, normalized."""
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


DEFAULT_APP = "default"


class SalesforceOrgApp(BaseModel):
    """One External Client App: its org's users log in through it.

    A local External Client App accepts only users of the org it was
    created in, so each further org brings its own app. The client secret
    stays on the server like the default app's.
    """

    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)

    key: str = Field(pattern=r"^[a-z][a-z0-9-]{1,31}$")
    label: str = Field(min_length=1, max_length=60)
    client_id: str = Field(min_length=1, max_length=256)
    client_secret: SecretStr
    login_base_url: str = "https://login.salesforce.com"

    @field_validator("login_base_url")
    @classmethod
    def validate_login(cls, value: str) -> str:
        return _login_origin(value)


# Hosted MCP servers that may be added by name. Discovery only: a tool from
# any of them executes only after a local capability review.
ADDITIONAL_MCP_SERVERS = ("metadata-experts", "salesforce-api-context")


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
    # "salesforce": each person signs in with their own Salesforce account and
    # works in their own org (app/security/sessions.py).
    # "extension": the Orglyst extension opens a session for the org its browser
    # is logged in to; with the "browser" provider every Salesforce request runs
    # in that browser (app/salesforce/browser_relay.py). Local backends only.
    auth_mode: Literal["disabled", "development", "salesforce", "extension"] = "disabled"
    session_ttl_seconds: int = Field(default=28_800, ge=300, le=604_800)
    dev_bearer_token: SecretStr | None = None
    dev_tenant_id: UUID | None = None
    dev_user_id: UUID | None = None
    request_timeout_seconds: float = Field(default=30, gt=0, le=300)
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
    llm_fallback_model: str | None = Field(default=None, min_length=1, max_length=200)
    llm_context_tokens: int = Field(default=4096, ge=1024, le=8192)
    llm_think: bool = False
    llm_keep_alive: str = Field(default="30m", pattern=r"^(?:-1|0|\d{1,4}[smh])$")
    agent_timeout_seconds: float = Field(default=100, gt=0, le=300)
    # Separate budgets so one step cannot consume the whole request. A summary
    # that misses its budget falls back to the verified deterministic answer.
    llm_summary_timeout_seconds: float = Field(default=30, gt=0, le=120)
    llm_summary_max_tokens: int = Field(default=48, ge=16, le=1024)
    # Record lists, counts and plain searches are already complete verified
    # sentences; a model rephrasing costs ~10-20 s on CPU. Opt in here.
    llm_summarize_record_lists: bool = False
    # General answers are brief by design: output tokens dominate CPU latency.
    llm_general_max_tokens: int = Field(default=80, ge=32, le=2048)
    llm_classify_timeout_seconds: float = Field(default=12, gt=0, le=60)
    max_concurrent_llm_requests: int = Field(default=1, ge=1, le=2)
    dev_salesforce_read_enabled: bool = False
    # --- Agent actions --------------------------------------------------------
    # read_only: no mutations. safe_write: create/update/delete records (deletes
    # always confirmed). full_agent: also platform/Setup actions, but only the
    # headless-360 operations listed in agent_platform_operations ("*" = any
    # discovered), always confirmed. Salesforce permissions still apply.
    agent_mode: Literal["read_only", "safe_write", "full_agent"] = "read_only"
    agent_confirm_writes: bool = True
    agent_platform_operations: tuple[str, ...] = ()
    # Pending confirmations expire; a stale preview must be re-requested.
    agent_confirmation_ttl_seconds: int = Field(default=600, ge=30, le=3600)
    extension_origins: tuple[str, ...] = ()
    demo_origins: tuple[str, ...] = ("http://localhost:5173",)
    # How the Agent reaches Salesforce. "direct": the Salesforce REST API on the
    # org's own My Domain, with the signed-in user's OAuth token (like the
    # extension). "browser": the same REST requests, made by the Orglyst
    # extension with its own Salesforce session; the backend holds no Salesforce
    # credential (needs AGENT_AUTH_MODE=extension). "mcp": Salesforce Hosted MCP
    # servers (opt-in). "native": the metadata-only tool set.
    salesforce_provider: Literal["direct", "mcp", "native", "browser"] = "direct"
    # "browser": how long one batch of Salesforce requests may take in the
    # extension, and how large its answer to the backend may be.
    browser_call_timeout_seconds: float = Field(default=45, gt=0, le=120)
    browser_max_result_bytes: int = Field(default=2_097_152, ge=65_536, le=8_388_608)
    mcp_server_url: str = "https://api.salesforce.com/platform/mcp/v1/platform/sobject-all"
    mcp_headless_url: str | None = None
    # Further Salesforce Hosted MCP servers, by reviewed name (same environment
    # as the primary). Their tools are discovered and listed; each one stays
    # blocked until it has a locally reviewed capability entry.
    mcp_additional_servers: tuple[str, ...] = ()
    mcp_timeout_seconds: float = Field(default=20, gt=0, le=55)
    mcp_connect_timeout_seconds: float = Field(default=5, gt=0, le=20)
    # Discovered tools are cached per MCP session. Every call is still checked
    # against the cache; this bounds how long before the cache is re-listed.
    mcp_discovery_ttl_seconds: float = Field(default=300, ge=0, le=3600)
    # A full object describe from Hosted MCP is ~200 KB for Account (picklists
    # included); bounded separately from other upstream responses.
    mcp_max_response_bytes: int = Field(default=1_048_576, ge=65_536, le=4_194_304)
    llm_api_key: SecretStr | None = None
    database_url: SecretStr | None = None
    # Development-only durable connection store (sealed ciphertext + metadata).
    # Unset keeps authorizations in memory, so a restart drops them.
    connection_store_path: Path | None = None

    # --- Salesforce OAuth (Phase 2) ---------------------------------------
    # Client credentials belong to the server alone. They are never sent to the
    # extension, never logged, and never placed in model context.
    salesforce_client_id: str | None = Field(default=None, min_length=1, max_length=256)
    salesforce_client_secret: SecretStr | None = None
    salesforce_redirect_uri: str | None = Field(default=None, min_length=1, max_length=512)
    salesforce_login_base_url: str = "https://login.salesforce.com"
    # Direct access needs "api"; add "mcp_api" only for the opt-in MCP provider.
    salesforce_scopes: str = "api refresh_token"
    # Name of this backend's own login app (the settings above) where people
    # choose their org.
    salesforce_app_label: str = Field(default="Default org", min_length=1, max_length=60)
    # Further orgs, each with its own External Client App (JSON list; see
    # .env.example). Users choose their org before logging in.
    salesforce_org_apps: tuple[SalesforceOrgApp, ...] = Field(default=(), max_length=50)
    # Install link of the packaged External Client App (salesforce-package/).
    # Users of an org that has not installed it are shown this link.
    salesforce_package_install_url: str | None = Field(default=None, max_length=256)
    oauth_state_ttl_seconds: int = Field(default=600, ge=60, le=1800)
    # 32 bytes, base64url-encoded: the data-encryption key for the token vault.
    token_encryption_key: SecretStr | None = None

    @field_validator("mcp_server_url", "mcp_headless_url")
    @classmethod
    def validate_mcp_endpoint(cls, value: str | None, info: object) -> str | None:
        if value is None:
            return None
        allowed = {
            "https://api.salesforce.com/platform/mcp/v1/" + env + "platform/" + name
            for env in ("", "sandbox/")
            for name in ("sobject-reads", "sobject-all", "headless-360")
        }
        if value not in allowed:
            raise ValueError(
                "Only approved Salesforce Hosted MCP endpoints are allowed; "
                "the local tool policy enforces read-only access"
            )
        return value

    @field_validator("mcp_additional_servers")
    @classmethod
    def validate_additional_servers(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        unknown = [value for value in values if value not in ADDITIONAL_MCP_SERVERS]
        if unknown or len(set(values)) != len(values):
            raise ValueError(
                "Additional MCP servers must be distinct names from: "
                + ", ".join(ADDITIONAL_MCP_SERVERS)
            )
        return values

    @property
    def salesforce_apps(self) -> tuple[SalesforceOrgApp, ...]:
        """This backend's own login app first, then one per further org."""
        own: tuple[SalesforceOrgApp, ...] = ()
        if self.salesforce_client_id and self.salesforce_client_secret:
            own = (
                SalesforceOrgApp(
                    key=DEFAULT_APP,
                    label=self.salesforce_app_label,
                    client_id=self.salesforce_client_id,
                    client_secret=self.salesforce_client_secret,
                    login_base_url=self.salesforce_login_base_url,
                ),
            )
        return own + self.salesforce_org_apps

    def salesforce_app(self, key: str) -> SalesforceOrgApp | None:
        return next((app for app in self.salesforce_apps if app.key == key), None)

    @property
    def mcp_additional_urls(self) -> tuple[tuple[str, str], ...]:
        base = self.mcp_server_url.rsplit("/", 1)[0]
        return tuple((name, f"{base}/{name}") for name in self.mcp_additional_servers)

    @property
    def mcp_endpoint_urls(self) -> frozenset[str]:
        """Every MCP URL this backend may connect to; nothing else is reachable."""
        urls = {self.mcp_server_url, *(url for _, url in self.mcp_additional_urls)}
        if self.mcp_headless_url:
            urls.add(self.mcp_headless_url)
        return frozenset(urls)

    @field_validator("extension_origins")
    @classmethod
    def validate_extension_origins(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        import re

        if any(not re.fullmatch(r"chrome-extension://[a-p]{32}", value) for value in values):
            raise ValueError("Use explicit Chrome extension origins, without wildcards")
        return values

    @field_validator("demo_origins")
    @classmethod
    def validate_demo_origins(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        for value in values:
            url = urlsplit(value)
            if (
                url.scheme != "http"
                or url.hostname not in {"localhost", "127.0.0.1"}
                or url.username
                or url.password
                or url.query
                or url.fragment
                or url.path not in {"", "/"}
                or url.port is None
            ):
                raise ValueError("Demo origins must be explicit loopback HTTP origins with ports")
        return tuple(value.rstrip("/") for value in values)

    @field_validator("salesforce_login_base_url")
    @classmethod
    def validate_login_host(cls, value: str) -> str:
        return _login_origin(value)

    @field_validator("salesforce_org_apps")
    @classmethod
    def validate_org_apps(cls, apps: tuple[SalesforceOrgApp, ...]) -> tuple[SalesforceOrgApp, ...]:
        keys = [app.key for app in apps]
        if DEFAULT_APP in keys:
            raise ValueError(f'"{DEFAULT_APP}" names this backend\'s own login app')
        if len(set(keys)) != len(keys):
            raise ValueError("Each org app needs its own key")
        return apps

    @field_validator("salesforce_package_install_url")
    @classmethod
    def validate_install_url(cls, value: str | None) -> str | None:
        """Only Salesforce's own package installer, for one package version."""
        if value is None or not value.strip():
            return None
        url = urlsplit(value.strip())
        query = parse_qs(url.query)
        if (
            url.scheme != "https"
            or url.hostname not in {"login.salesforce.com", "test.salesforce.com"}
            or url.port not in {None, 443}
            or url.username
            or url.password
            or url.fragment
            or url.path != "/packaging/installPackage.apexp"
            or set(query) != {"p0"}
            or len(query["p0"]) != 1
            or not re.fullmatch(r"04t[A-Za-z0-9]{12}([A-Za-z0-9]{3})?", query["p0"][0])
        ):
            raise ValueError(
                "Use the package install link Salesforce prints: "
                "https://login.salesforce.com/packaging/installPackage.apexp?p0=04t..."
            )
        return value.strip()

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
        if not self.mcp_server_url.endswith(("/sobject-reads", "/sobject-all")):
            raise ValueError("The primary MCP endpoint must be SObject Reads or SObject All")
        if self.mcp_headless_url and not self.mcp_headless_url.endswith("/headless-360"):
            raise ValueError("The optional MCP endpoint must be Headless 360")
        if self.mcp_headless_url:
            primary_sandbox = "/sandbox/" in self.mcp_server_url
            headless_sandbox = "/sandbox/" in self.mcp_headless_url
            if primary_sandbox != headless_sandbox:
                raise ValueError("MCP endpoints must use the same Salesforce environment")
            if float(self.salesforce_api_version) < 67:
                raise ValueError("Headless 360 requires Salesforce API v67.0 or later")
        if self.auth_mode == "development":
            if self.environment == "production":
                raise ValueError("Development authentication is forbidden in production")
            if not self.dev_bearer_token or len(self.dev_bearer_token.get_secret_value()) < 32:
                raise ValueError(
                    "Development authentication requires a token of at least 32 characters"
                )
            if self.dev_tenant_id is None or self.dev_user_id is None:
                raise ValueError("Development authentication requires server-configured identity")
        if self.auth_mode == "salesforce":
            if not (
                self.salesforce_client_id
                and self.salesforce_client_secret
                and self.salesforce_redirect_uri
                and self.token_encryption_key
            ):
                raise ValueError(
                    "Salesforce sign-in needs the External Client App credentials, the "
                    "redirect URI and a token encryption key"
                )
            if not self.demo_origins:
                raise ValueError("Salesforce sign-in returns to the first AGENT_DEMO_ORIGINS entry")
        if (self.auth_mode == "extension") != (self.salesforce_provider == "browser"):
            raise ValueError(
                "AGENT_AUTH_MODE=extension and AGENT_SALESFORCE_PROVIDER=browser go together"
            )
        if self.auth_mode == "extension":
            # The extension reports which org and user it is; nothing here can verify
            # that, so this mode serves one person's local backend, never a shared one.
            if self.environment == "production":
                raise ValueError("Extension sessions are for a local backend, not production")
            if not self.extension_origins:
                raise ValueError("Extension sessions need AGENT_EXTENSION_ORIGINS")
        if self.llm_provider != "disabled" and not self.llm_model:
            raise ValueError("Select an explicit model when enabling an LLM provider")
        if self.environment == "production" and self.connection_store_path is not None:
            raise ValueError("The file connection store is for local development only")
        if self.environment == "production" and self.database_url:
            if not self.database_url.get_secret_value().startswith("postgresql+asyncpg://"):
                raise ValueError("Production persistence requires PostgreSQL")
        return self
