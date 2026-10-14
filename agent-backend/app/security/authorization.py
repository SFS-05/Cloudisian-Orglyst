from enum import StrEnum

from app.common.errors import AuthorizationError, ToolAuthorizationError
from app.security.tenant import TenantContext


class ToolRisk(StrEnum):
    READ_ONLY = "READ_ONLY"
    ANALYSIS = "ANALYSIS"
    MUTATING = "MUTATING"
    DESTRUCTIVE = "DESTRUCTIVE"
    # Metadata, users, permissions, Apex, Setup: platform administration.
    ADMIN = "ADMIN"


# The default ceiling. Anything above it needs an explicit AgentPermissionPolicy.
READ_RISKS = frozenset({ToolRisk.READ_ONLY, ToolRisk.ANALYSIS})


def require_permission(context: TenantContext, permission: str) -> None:
    if permission not in context.permissions:
        raise AuthorizationError()


def authorize_tool(
    context: TenantContext,
    required: frozenset[str],
    risk: ToolRisk,
    allowed: frozenset[ToolRisk] = READ_RISKS,
) -> None:
    if risk not in allowed or not required.issubset(context.permissions):
        raise ToolAuthorizationError()
