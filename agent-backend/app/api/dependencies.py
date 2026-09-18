from typing import cast

from fastapi import Request

from app.common.errors import AuthorizationError
from app.security.authentication import Authenticator
from app.security.tenant import TenantContext


async def tenant_context(request: Request) -> TenantContext:
    if request.headers.get("x-tenant-id") or request.headers.get("x-salesforce-session"):
        raise AuthorizationError()
    authenticator = cast(Authenticator, request.app.state.authenticator)
    context = await authenticator.authenticate(request.headers.get("authorization"))
    request.state.tenant_context = context
    return context
