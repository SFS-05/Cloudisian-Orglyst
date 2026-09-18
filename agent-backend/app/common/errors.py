class ApplicationError(Exception):
    status_code = 500
    code = "internal_error"
    public_message = "An internal error occurred."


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


class SalesforceRateLimitError(SalesforceError):
    status_code = 429
    code = "salesforce_rate_limit"
    public_message = "Salesforce capacity is temporarily unavailable."


class SalesforceTimeoutError(SalesforceError):
    status_code = 504
    code = "salesforce_timeout"
    public_message = "Salesforce did not respond in time."


class ToolValidationError(ApplicationError):
    status_code = 422
    code = "tool_validation_error"
    public_message = "Tool input or output failed validation."


class ToolAuthorizationError(AuthorizationError):
    code = "tool_forbidden"


class LLMUnavailableError(ApplicationError):
    status_code = 503
    code = "llm_unavailable"
    public_message = "The configured language model is unavailable."


class LLMTimeoutError(LLMUnavailableError):
    status_code = 504
    code = "llm_timeout"
    public_message = "The language model did not respond in time."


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
