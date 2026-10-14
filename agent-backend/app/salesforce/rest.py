"""Read-only Salesforce REST client.

Every method is an explicit, named capability. There is deliberately no
`get(url)` and no `request(method, url, body)`: an agent tool must not be able
to reach an arbitrary endpoint, and the surface a future planner can invoke is
exactly the list of methods below.

All egress goes through `SalesforceTransport`, which owns authorization, host
pinning, timeouts, retries and error translation.
"""

from datetime import UTC, datetime
from urllib.parse import quote, urlencode

from app.common.errors import SalesforceError
from app.config.settings import Settings
from app.salesforce.api_models import (
    ApiKind,
    Coverage,
    SalesforceDescribeResult,
    SalesforceFieldDescribe,
    SalesforcePage,
    SalesforceQueryResult,
    SalesforceRecord,
)
from app.salesforce.models import SalesforceConnection, SalesforceLimit, SalesforceLimits
from app.salesforce.transport import SalesforceTransport
from app.security.authorization import require_permission
from app.security.tenant import TenantContext

# Object and field API names are bounded and character-checked before they are
# ever placed in a path or a SOQL fragment.
_API_NAME_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")
MAX_SOQL_LENGTH = 20_000


def validate_api_name(value: str) -> str:
    if not value or len(value) > 255 or not set(value) <= _API_NAME_CHARS:
        raise SalesforceError()
    return value


def validate_soql(soql: str) -> str:
    """Bound the query and refuse anything that is not a read.

    SOQL cannot express DML, so this is defence in depth rather than the only
    protection — but a caller reaching for `DELETE` is a bug worth failing on
    rather than forwarding.
    """
    text = soql.strip()
    if not text or len(text) > MAX_SOQL_LENGTH:
        raise SalesforceError()
    if not text[:6].upper().startswith("SELECT"):
        raise SalesforceError()
    if any(character in text for character in "\x00\r\n") and "\n" not in text.strip():
        raise SalesforceError()
    return text


class ReadOnlySalesforceRESTClient:
    def __init__(self, transport: SalesforceTransport, settings: Settings) -> None:
        self._transport = transport
        self._settings = settings

    @property
    def _version(self) -> str:
        return self._settings.salesforce_api_version

    def _base(self) -> str:
        return f"/services/data/v{self._version}"

    # --- limits -------------------------------------------------------------

    async def read_limits(
        self, context: TenantContext, connection: SalesforceConnection
    ) -> SalesforceLimits:
        require_permission(context, "salesforce:limits:read")
        data, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.REST,
            operation="read_limits",
            path=f"{self._base()}/limits/",
        )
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

    # --- query --------------------------------------------------------------

    async def query_soql(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        soql: str,
        *,
        max_records: int | None = None,
        max_pages: int | None = None,
    ) -> SalesforceQueryResult:
        """Run a SOQL query, walking pages within an explicit budget."""
        require_permission(context, "salesforce:data:read")
        return await self._query(
            context,
            connection,
            soql,
            api=ApiKind.REST,
            base=f"{self._base()}/query",
            operation="query_soql",
            max_records=max_records,
            max_pages=max_pages,
        )

    async def query_more(
        self, context: TenantContext, connection: SalesforceConnection, next_records_url: str
    ) -> SalesforcePage:
        """Fetch one further page from a locator Salesforce issued.

        The locator is validated as a rooted path belonging to this API version,
        so a fabricated `nextRecordsUrl` cannot redirect the walk.
        """
        require_permission(context, "salesforce:data:read")
        path = self._validate_locator(next_records_url)
        data, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.REST,
            operation="query_more",
            path=path,
        )
        return self._page(data)

    # --- describe -----------------------------------------------------------

    async def describe_sobject(
        self, context: TenantContext, connection: SalesforceConnection, sobject: str
    ) -> SalesforceDescribeResult:
        require_permission(context, "salesforce:schema:read")
        name = validate_api_name(sobject)
        data, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.REST,
            operation="describe_sobject",
            path=f"{self._base()}/sobjects/{quote(name, safe='')}/describe/",
        )
        if not isinstance(data, dict):
            raise SalesforceError()
        raw_fields = data.get("fields")
        fields: list[SalesforceFieldDescribe] = []
        coverage: Coverage = Coverage.COMPLETE
        limitations: tuple[str, ...] = ()
        if isinstance(raw_fields, list):
            for item in raw_fields:
                if not isinstance(item, dict):
                    continue
                references = item.get("referenceTo")
                fields.append(
                    SalesforceFieldDescribe(
                        name=str(item.get("name", ""))[:255],
                        label=str(item.get("label", ""))[:255],
                        type=str(item.get("type", ""))[:64],
                        custom=bool(item.get("custom", False)),
                        nillable=bool(item.get("nillable", True)),
                        updateable=bool(item.get("updateable", False)),
                        reference_to=tuple(
                            str(value)[:255]
                            for value in (references if isinstance(references, list) else [])
                            if isinstance(value, str)
                        ),
                    )
                )
        else:
            coverage = Coverage.PARTIAL
            limitations = ("Salesforce returned no field list for this object.",)
        return SalesforceDescribeResult(
            name=str(data.get("name", name))[:255],
            label=str(data.get("label", ""))[:255],
            custom=bool(data.get("custom", False)),
            queryable=bool(data.get("queryable", True)),
            fields=tuple(fields),
            coverage=coverage,
            limitations=limitations,
            api_version=self._version,
            org_id=connection.org_id,
            connection_id=connection.connection_id,
            tenant_id=connection.tenant_id,
            retrieved_at=datetime.now(UTC),
        )

    # --- shared query walk --------------------------------------------------

    async def _query(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        soql: str,
        *,
        api: ApiKind,
        base: str,
        operation: str,
        max_records: int | None,
        max_pages: int | None,
    ) -> SalesforceQueryResult:
        text = validate_soql(soql)
        record_budget = min(
            max_records or self._settings.salesforce_max_query_records,
            self._settings.salesforce_max_query_records,
        )
        page_budget = min(
            max_pages or self._settings.salesforce_max_query_pages,
            self._settings.salesforce_max_query_pages,
        )

        data, _ = await self._transport.request(
            context,
            connection,
            api=api,
            operation=operation,
            path=f"{base}?{urlencode({'q': text})}",
        )
        page = self._page(data)
        records: list[SalesforceRecord] = list(page.records)
        coverage, limitations, pages = Coverage.COMPLETE, [], 1
        cursor = page.next_records_url if not page.done else None

        while cursor:
            if pages >= page_budget:
                coverage = Coverage.PARTIAL
                limitations.append(
                    f"Stopped after {pages} pages; the org holds more matching records."
                )
                break
            if len(records) >= record_budget:
                coverage = Coverage.PARTIAL
                limitations.append(
                    f"Stopped at {len(records)} records; the org holds more matching records."
                )
                break
            following = await self._transport.request(
                context,
                connection,
                api=api,
                operation=f"{operation}_more",
                path=self._validate_locator(cursor),
            )
            page = self._page(following[0])
            records.extend(page.records)
            pages += 1
            cursor = page.next_records_url if not page.done else None

        if len(records) > record_budget:
            records = records[:record_budget]
            if coverage is Coverage.COMPLETE:
                coverage = Coverage.PARTIAL
                limitations.append(f"Truncated to the {record_budget}-record budget.")

        return SalesforceQueryResult(
            records=tuple(records),
            total_size=page.total_size or len(records),
            coverage=coverage,
            pages_fetched=pages,
            limitations=tuple(limitations),
            api=api,
            api_version=self._version,
            org_id=connection.org_id,
            connection_id=connection.connection_id,
            tenant_id=connection.tenant_id,
            retrieved_at=datetime.now(UTC),
            soql=text,
        )

    def _page(self, data: object) -> SalesforcePage:
        if not isinstance(data, dict):
            raise SalesforceError()
        raw = data.get("records")
        records = (
            tuple(item for item in raw if isinstance(item, dict)) if isinstance(raw, list) else ()
        )
        total = data.get("totalSize")
        nxt = data.get("nextRecordsUrl")
        return SalesforcePage(
            records=records,
            total_size=total if type(total) is int and total >= 0 else len(records),
            done=bool(data.get("done", True)),
            next_records_url=nxt[:1024] if isinstance(nxt, str) else None,
        )

    def _validate_locator(self, value: str) -> str:
        """A query locator must be a rooted path under this API's data service."""
        expected = f"/services/data/v{self._version}/"
        if not isinstance(value, str) or not value.startswith(expected) or len(value) > 1024:
            raise SalesforceError()
        if ".." in value or "//" in value[1:] or "@" in value:
            raise SalesforceError()
        return value


class ReadOnlySalesforceClient:
    """Aggregates the read capabilities a future tool layer depends on."""

    def __init__(
        self,
        rest: ReadOnlySalesforceRESTClient,
        tooling: object | None = None,
        metadata: object | None = None,
    ) -> None:
        self.rest = rest
        self.tooling = tooling
        self.metadata = metadata
