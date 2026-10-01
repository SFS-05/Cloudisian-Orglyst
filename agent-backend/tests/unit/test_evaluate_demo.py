from uuid import uuid4

from scripts.evaluate_demo_agent import development_token


def test_real_evaluator_prefers_explicit_process_token(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_DEV_BEARER_TOKEN", "process-token-value")
    assert development_token(tmp_path / "missing.env") == "process-token-value"


def test_real_evaluator_loads_backend_development_token(monkeypatch, tmp_path):
    monkeypatch.delenv("AGENT_DEV_BEARER_TOKEN", raising=False)
    token = "local-development-token-value-1234567890"
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            (
                "AGENT_ENVIRONMENT=development",
                "AGENT_AUTH_MODE=development",
                f"AGENT_DEV_BEARER_TOKEN={token}",
                f"AGENT_DEV_TENANT_ID={uuid4()}",
                f"AGENT_DEV_USER_ID={uuid4()}",
            )
        ),
        encoding="utf-8",
    )
    assert development_token(env_file) == token
