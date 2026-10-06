import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.api.routes.auth import _browser_completion_page
from app.api.schemas import ChatResponse, ErrorResponse
from app.common import errors
from app.config.settings import Settings
from app.main import create_app


def test_openapi_version_and_strict_request(settings):
    with TestClient(create_app(settings)) as client:
        schema = client.get("/openapi.json").json()
        assert schema["info"]["version"] == "0.1.0"
        # Exact set: an endpoint added without updating this line is a
        # deliberate contract change, not an accident.
        assert set(schema["paths"]) == {
            "/health",
            "/ready",
            "/api/v1/health",
            "/api/v1/agent/chat",
            "/api/v1/agent/status",
            "/api/v1/agent/model-check",
            "/api/v1/agent/capabilities",
            "/api/v1/agent/actions/{action_id}/confirm",
            "/api/v1/agent/actions/{action_id}/cancel",
            "/api/v1/agent/platform/discover",
            "/api/v1/agent/metadata/{object_name}",
            "/api/v1/auth/salesforce/start",
            "/api/v1/auth/salesforce/callback",
            "/api/v1/auth/salesforce/connections",
            "/api/v1/auth/salesforce/connections/{connection_id}",
            "/api/v1/auth/salesforce/disconnect/{connection_id}",
            "/api/v1/auth/salesforce/mode",
            "/api/v1/auth/salesforce/login",
            "/api/v1/auth/salesforce/session",
            "/api/v1/auth/salesforce/logout",
            # Extension mode: sessions for the extension, and Salesforce's answers it relays.
            "/api/v1/auth/extension/session",
            "/api/v1/auth/extension/logout",
            "/api/v1/agent/runs/{run_id}/results",
        }
        request = schema["components"]["schemas"]["ChatRequest"]
        assert request["additionalProperties"] is False
        assert set(request["properties"]) == {"message", "conversation_id"}
        response = client.post(
            "/api/v1/agent/chat",
            json={"message": "q"},
            headers={"Authorization": "Bearer " + settings.dev_bearer_token.get_secret_value()},
        )
        ChatResponse.model_validate(response.json())


@pytest.mark.parametrize(
    "error_type",
    [
        errors.AuthenticationError,
        errors.AuthorizationError,
        errors.SalesforceError,
        errors.SalesforceRateLimitError,
        errors.SalesforceTimeoutError,
        errors.ToolValidationError,
        errors.ToolAuthorizationError,
        errors.LLMUnavailableError,
        errors.LLMTimeoutError,
        errors.ContextLimitError,
        errors.TenantIsolationError,
        errors.ResourceLimitError,
        errors.RequestTimeoutError,
    ],
)
def test_structured_errors_never_expose_exception_text(settings, error_type):
    app = create_app(settings)

    @app.get("/error-test")
    async def fail():
        raise error_type("private-token")

    with TestClient(app) as client:
        response = client.get("/error-test")
        assert response.status_code == error_type.status_code
        assert "private-token" not in response.text
        parsed = ErrorResponse.model_validate(response.json())
        assert parsed.error.code == error_type.code
        assert str(parsed.request_id) == response.headers["X-Request-ID"]


def test_unexpected_error_sanitized(settings):
    app = create_app(settings)

    @app.get("/error-test")
    async def fail():
        raise RuntimeError("private-token")

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get("/error-test")
        assert response.status_code == 500
        assert "private-token" not in response.text
        ErrorResponse.model_validate(response.json())


def test_standalone_demo_cors_is_exact_and_oauth_completion_has_fixed_target(settings):
    with TestClient(create_app(settings)) as client:
        allowed = client.options(
            "/api/v1/agent/status",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
            },
        )
        assert allowed.headers["access-control-allow-origin"] == "http://localhost:5173"
        denied = client.options(
            "/api/v1/agent/status",
            headers={"Origin": "http://evil.test", "Access-Control-Request-Method": "GET"},
        )
        assert "access-control-allow-origin" not in denied.headers
        page = _browser_completion_page(settings)
        body = bytes(page.body).decode()
        assert "postMessage" in body and '"http://localhost:5173"' in body
        assert "salesforce-oauth-connected" in body
        assert "callbackUrl" not in body and "*" not in body


def test_demo_origin_rejects_wildcards_and_non_loopback():
    for origin in ("*", "https://localhost:5173", "http://example.com:5173"):
        with pytest.raises(ValidationError):
            Settings(_env_file=None, demo_origins=(origin,))
