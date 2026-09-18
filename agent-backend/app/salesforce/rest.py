import asyncio
from datetime import UTC, datetime

import httpx

from app.common.errors import (
    SalesforceError,
    SalesforceRateLimitError,
    SalesforceTimeoutError,
    TenantIsolationError,
)
from app.common.http import bounded_json
from app.config.settings import Settings
from app.salesforce.auth import SalesforceAuthProvider
from app.salesforce.models import SalesforceConnection, SalesforceLimit, SalesforceLimits
from app.security.authorization import require_permission
from app.security.tenant import TenantContext


class ReadOnlySalesforceRESTClient:
    def __init__(
        self,
        client: httpx.AsyncClient,
        auth: SalesforceAuthProvider,
        settings: Settings,
    ) -> None:
        self._client = client
        self._auth = auth
        self._settings = settings

    async def read_limits(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
    ) -> SalesforceLimits:
        context.require_tenant(connection.tenant_id)
        require_permission(context, "salesforce:limits:read")
        # Validate again at the transport boundary, including objects constructed by internal code.
        connection = SalesforceConnection.model_validate(connection.model_dump())
        try:
            async with asyncio.timeout(self._settings.salesforce_timeout_seconds):
                token = await self._auth.access_token(context, connection)
                context.require_tenant(token.tenant_id)
                if (
                    token.connection_id != connection.connection_id
                    or token.org_id != connection.org_id
                ):
                    raise TenantIsolationError()
                if token.expires_at <= datetime.now(UTC):
                    raise SalesforceError()
                path = f"/services/data/v{self._settings.salesforce_api_version}/limits/"
                data = await bounded_json(
                    self._client,
                    "GET",
                    connection.instance_url + path,
                    headers={"Authorization": "Bearer " + token.access_token.get_secret_value()},
                    io_timeout=self._settings.salesforce_timeout_seconds,
                    max_bytes=self._settings.max_upstream_response_bytes,
                )
        except (TimeoutError, httpx.TimeoutException):
            raise SalesforceTimeoutError() from None
        except httpx.HTTPStatusError as error:
            if error.response.status_code == 429:
                raise SalesforceRateLimitError() from None
            # Salesforce also reports REQUEST_LIMIT_EXCEEDED as HTTP 403.
            if error.response.status_code == 403:
                # Never read or expose arbitrary error bodies; 403 remains a safe generic failure.
                raise SalesforceError() from None
            raise SalesforceError() from None
        except (httpx.HTTPError, ValueError):
            raise SalesforceError() from None
        if not isinstance(data, dict):
            raise SalesforceError()
        limits: dict[str, SalesforceLimit] = {}
        for name, item in data.items():
            if not isinstance(item, dict):
                raise SalesforceError()
            maximum, remaining = item.get("Max"), item.get("Remaining")
            if (
                type(maximum) is not int
                or type(remaining) is not int
                or maximum < 0
                or remaining < 0
            ):
                raise SalesforceError()
            limits[name] = SalesforceLimit(maximum=maximum, remaining=remaining)
        return SalesforceLimits(values=limits, retrieved_at=datetime.now(UTC))


class ReadOnlySalesforceClient:
    def __init__(self, rest: ReadOnlySalesforceRESTClient) -> None:
        self.rest = rest
