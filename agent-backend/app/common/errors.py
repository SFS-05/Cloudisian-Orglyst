from enum import StrEnum


class FailureKind(StrEnum):
    """Why a step failed, so callers stop collapsing everything into one message."""

    AUTH_FAILURE = "AUTH_FAILURE"
    MCP_TRANSPORT_FAILURE = "MCP_TRANSPORT_FAILURE"
    MCP_TIMEOUT = "MCP_TIMEOUT"
    MCP_INITIALIZATION_FAILURE = "MCP_INITIALIZATION_FAILURE"
    TOOL_NOT_FOUND = "TOOL_NOT_FOUND"
    TOOL_FAILURE = "TOOL_FAILURE"
    SALESFORCE_QUERY_FAILURE = "SALESFORCE_QUERY_FAILURE"
    MODEL_TIMEOUT = "MODEL_TIMEOUT"
    MODEL_FAILURE = "MODEL_FAILURE"
    # Action-oriented outcomes.
    AUTHORIZATION_ERROR = "AUTHORIZATION_ERROR"
    SCHEMA_ERROR = "SCHEMA_ERROR"
    VALIDATION_ERROR = "VALIDATION_ERROR"
    RECORD_NOT_FOUND = "RECORD_NOT_FOUND"
    AMBIGUOUS_TARGET = "AMBIGUOUS_TARGET"
    CONFIRMATION_REQUIRED = "CONFIRMATION_REQUIRED"
    PLATFORM_ACTION_UNAVAILABLE = "PLATFORM_ACTION_UNAVAILABLE"
    VERIFICATION_FAILED = "VERIFICATION_FAILED"


class ApplicationError(Exception):
    status_code = 500
    code = "internal_error"
    public_message = "An internal error occurred."
    failure: FailureKind | None = None


class AuthenticationError(ApplicationError):
    status_code = 401
    code = "authentication_required"
    public_message = "Valid backend authentication is required."


class AuthorizationError(ApplicationError):
    status_code = 403
    code = "forbidden"
    public_message = "This operation is not permitted."


class TenantIsolationError(AuthorizationError):
    code = "tenant_isolation_error"


class SalesforceError(ApplicationError):
    status_code = 502
    code = "salesforce_error"
    public_message = "Salesforce could not complete this read operation."
    failure = FailureKind.TOOL_FAILURE


class SalesforceRateLimitError(SalesforceError):
    status_code = 429
    code = "salesforce_rate_limit"
    public_message = "Salesforce capacity is temporarily unavailable."


class SalesforceTimeoutError(SalesforceError):
    status_code = 504
    code = "salesforce_timeout"
    public_message = "Salesforce did not respond in time."
    failure = FailureKind.MCP_TIMEOUT


class ToolValidationError(ApplicationError):
    status_code = 422
    code = "tool_validation_error"
    public_message = "Tool input or output failed validation."


class ToolAuthorizationError(AuthorizationError):
    code = "tool_forbidden"
    failure = FailureKind.AUTHORIZATION_ERROR


class ConfirmationRequiredError(ToolAuthorizationError):
    code = "confirmation_required"
    failure = FailureKind.CONFIRMATION_REQUIRED
    public_message = "This action changes Salesforce and needs your confirmation first."


class LLMUnavailableError(ApplicationError):
    status_code = 503
    code = "llm_unavailable"
    public_message = "The configured language model is unavailable."
    failure = FailureKind.MODEL_FAILURE


class LLMTimeoutError(LLMUnavailableError):
    status_code = 504
    code = "llm_timeout"
    public_message = "The language model did not respond in time."
    failure = FailureKind.MODEL_TIMEOUT


class ContextLimitError(ApplicationError):
    status_code = 422
    code = "context_limit"
    public_message = "Selected evidence exceeds the context budget."


class ResourceLimitError(ApplicationError):
    status_code = 429
    code = "resource_limit"
    public_message = "The operation exceeded its resource budget."


class RequestTimeoutError(ApplicationError):
    status_code = 504
    code = "request_timeout"
    public_message = "The request exceeded its time budget."
