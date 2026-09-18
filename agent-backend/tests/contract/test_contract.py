import pytest
from fastapi.testclient import TestClient

from app.api.schemas import ChatResponse, ErrorResponse
from app.common import errors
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
            "/api/v1/auth/salesforce/start",
            "/api/v1/auth/salesforce/callback",
            "/api/v1/auth/salesforce/connections",
            "/api/v1/auth/salesforce/connections/{connection_id}",
            "/api/v1/auth/salesforce/disconnect/{connection_id}",
        }
        request = schema["components"]["schemas"]["ChatRequest"]
        assert request["additionalProperties"] is False
        assert set(request["properties"]) == {"message"}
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
