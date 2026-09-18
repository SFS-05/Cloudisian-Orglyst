"""Small, bounded request cache for Salesforce reads.

Deliberately modest: a short-lived in-memory map with a TTL and an entry cap,
not a metadata warehouse. Persistent org caching is a later decision with its
own retention and privacy questions.

Two properties matter more than hit rate:

1. **Keys are scoped to tenant + connection + org.** A cache that can return one
   tenant's records to another is worse than no cache, so the scope is part of
   the key rather than something a caller remembers to pass.
2. **Nothing authentication-related is cacheable.** Tokens, identity responses
   and limits go nowhere near this; only deterministic read results do.
"""

from collections import OrderedDict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from uuid import UUID

from app.security.tenant import TenantContext


@dataclass(frozen=True)
class CacheScope:
    """The isolation boundary. Every key is derived from one of these."""

    tenant_id: UUID
    connection_id: UUID
    org_id: str

    def key(self, operation: str, payload: str) -> str:
        # Hashing the payload keeps SOQL text — which can contain filter values —
        # out of the key space while remaining stable and collision-resistant.
        digest = sha256(payload.encode("utf-8")).hexdigest()
        return f"{self.tenant_id}:{self.connection_id}:{self.org_id}:{operation}:{digest}"


@dataclass
class _Entry[T]:
    value: T
    expires_at: datetime


class RequestCache[T]:
    """TTL + LRU bounded cache. Not shared across processes."""

    def __init__(self, *, ttl_seconds: float = 60.0, max_entries: int = 256) -> None:
        self._ttl = timedelta(seconds=ttl_seconds)
        self._max = max_entries
        self._entries: OrderedDict[str, _Entry[T]] = OrderedDict()

    def get(
        self, context: TenantContext, scope: CacheScope, operation: str, payload: str
    ) -> T | None:
        # The caller's context must own the scope. Without this a stale scope
        # object could read across tenants even though the key encodes one.
        context.require_tenant(scope.tenant_id)
        key = scope.key(operation, payload)
        entry = self._entries.get(key)
        if entry is None:
            return None
        if entry.expires_at <= datetime.now(UTC):
            del self._entries[key]
            return None
        self._entries.move_to_end(key)
        return entry.value

    def put(
        self, context: TenantContext, scope: CacheScope, operation: str, payload: str, value: T
    ) -> None:
        context.require_tenant(scope.tenant_id)
        key = scope.key(operation, payload)
        self._entries[key] = _Entry(value=value, expires_at=datetime.now(UTC) + self._ttl)
        self._entries.move_to_end(key)
        while len(self._entries) > self._max:
            self._entries.popitem(last=False)

    def invalidate_connection(self, connection_id: UUID) -> None:
        """Drop everything for one connection — used when it is disconnected."""
        marker = f":{connection_id}:"
        for key in [key for key in self._entries if marker in key]:
            del self._entries[key]

    def clear(self) -> None:
        self._entries.clear()

    def __len__(self) -> int:
        return len(self._entries)
