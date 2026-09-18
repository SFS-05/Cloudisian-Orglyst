import pytest
from pydantic import ValidationError

from app.config.settings import Settings


@pytest.mark.parametrize(
    "values",
    [
        {"max_tool_calls": 0},
        {"max_agent_iterations": 0},
        {"max_context_bytes": 10},
        {"max_concurrent_requests": 0},
        {"request_timeout_seconds": -1},
        {"llm_provider": "unrecognized"},
        {"llm_provider": "ollama"},
        {"ollama_base_url": "file:///etc/passwd"},
        {"vllm_base_url": "http://user:secret@localhost"},
        {"ollama_base_url": "http://localhost/api?secret=value"},
        {"auth_mode": "development"},
        {"auth_mode": "development", "environment": "production"},
        {"database_url": "postgresql://localhost/db"},
        {"salesforce_api_version": "../query"},
        {"environment": "production", "database_url": "sqlite+aiosqlite://"},
    ],
)
def test_invalid_configuration_rejected(values):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, **values)


def test_safe_defaults_and_environment(monkeypatch):
    defaults = Settings(_env_file=None)
    assert defaults.llm_provider == defaults.auth_mode == "disabled"
    assert defaults.database_url is None
    monkeypatch.setenv("AGENT_MAX_TOOL_CALLS", "2")
    assert Settings(_env_file=None).max_tool_calls == 2


def test_empty_optional_compose_environment(monkeypatch):
    for name in ("DEV_TENANT_ID", "DEV_USER_ID", "DEV_BEARER_TOKEN", "LLM_MODEL"):
        monkeypatch.setenv("AGENT_" + name, "")
    settings = Settings(_env_file=None)
    assert settings.dev_tenant_id is None and settings.llm_model is None


def test_invalid_settings_never_include_secret_input():
    with pytest.raises(ValidationError) as error:
        # Deliberately the wrong type: the assertion below proves a rejected
        # value is not echoed back in the ValidationError message.
        Settings(_env_file=None, dev_tenant_id="private-value")  # type: ignore[arg-type]
    assert "private-value" not in str(error.value)
