from fastapi import Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from app.api.schemas import ErrorDetail, ErrorResponse
from app.common.errors import ApplicationError


def error_response(request: Request, code: str, message: str, status: int) -> JSONResponse:
    body = ErrorResponse(
        error=ErrorDetail(code=code, message=message),
        request_id=request.state.request_id,
        trace_id=request.state.trace_id,
    )
    headers = {"WWW-Authenticate": "Bearer"} if status == 401 else {}
    return JSONResponse(body.model_dump(mode="json"), status_code=status, headers=headers)


async def application_error_handler(request: Request, error: Exception) -> JSONResponse:
    if not isinstance(error, ApplicationError):
        return await unexpected_error_handler(request, error)
    request.state.error_type = type(error).__name__
    return error_response(request, error.code, error.public_message, error.status_code)


async def validation_error_handler(request: Request, error: Exception) -> JSONResponse:
    return error_response(request, "validation_error", "Request failed schema validation.", 422)


async def http_error_handler(request: Request, error: Exception) -> JSONResponse:
    status = error.status_code if isinstance(error, HTTPException) else 500
    return error_response(request, "http_error", "The HTTP request could not be completed.", status)


async def unexpected_error_handler(request: Request, error: Exception) -> JSONResponse:
    request.state.error_type = type(error).__name__
    response = error_response(request, "internal_error", "An internal error occurred.", 500)
    response.headers["X-Request-ID"] = str(request.state.request_id)
    response.headers["X-Trace-ID"] = str(request.state.trace_id)
    return response


ERROR_HANDLERS = (
    (ApplicationError, application_error_handler),
    (RequestValidationError, validation_error_handler),
    (HTTPException, http_error_handler),
    (Exception, unexpected_error_handler),
)
