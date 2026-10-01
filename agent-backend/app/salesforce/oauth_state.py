"""OAuth authorization state: CSRF defence for the Salesforce redirect.

A callback is accepted only when it presents a state value this server issued,
for this application user, that has not expired and has not been used before.
Possession of an authorization `code` proves nothing on its own — an attacker
can obtain a code from their own org and replay it at our callback to graft
their connection onto someone else's account.

State is held server-side rather than in a signed cookie so that single-use can
actually be enforced: a signed token remains valid until it expires, and
replay-once is exactly the property that matters here.
"""

import secrets
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID

from app.common.errors import ApplicationError
from app.security.sessions import digest

STATE_BYTES = 32
VERIFIER_BYTES = 64


class OAuthStateError(ApplicationError):
    """Unknown, expired, replayed, or mismatched state.

    One error for every failure mode on purpose. Telling a caller whether a
    state was unknown or merely expired helps only an attacker probing for a
    live value.
    """

    status_code = 400
    code = "oauth_state_invalid"
    public_message = "The authorization response could not be validated."


class OAuthBusyError(ApplicationError):
    status_code = 503
    code = "oauth_busy"
    public_message = "Too many Salesforce logins are in progress. Try again in a minute."


# No application identity exists yet when someone signs in with Salesforce.
NO_IDENTITY = UUID(int=0)


@dataclass(frozen=True)
class AuthorizationState:
    state: str
    code_verifier: str
    tenant_id: UUID
    user_id: UUID
    login_base_url: str
    created_at: datetime
    expires_at: datetime
    # "connect": an application user authorizes an org. "login": someone
    # signs in; the Salesforce identity becomes the application identity.
    purpose: Literal["connect", "login"] = "connect"
    login_nonce_digest: bytes | None = None
    # Which org's login app (settings.salesforce_apps) the flow uses.
    oauth_app: str = "default"

    def is_expired(self, now: datetime) -> bool:
        return now >= self.expires_at


@dataclass
class InMemoryStateStore:
    """Single-process state store.

    A multi-instance deployment must replace this with a shared store (Redis or
    the database) so state issued by one instance is redeemable by another and
    single-use holds across the fleet. Recorded in docs/security.md.
    """

    ttl_seconds: int
    # Sign-in starts without authentication, so pending state is bounded.
    max_entries: int = 10_000
    _entries: dict[str, AuthorizationState] = field(default_factory=dict)

    def issue(self, *, tenant_id: UUID, user_id: UUID, login_base_url: str) -> AuthorizationState:
        now = datetime.now(UTC)
        self._evict(now)
        if len(self._entries) >= self.max_entries:
            raise OAuthBusyError()
        entry = AuthorizationState(
            state=secrets.token_urlsafe(STATE_BYTES),
            code_verifier=secrets.token_urlsafe(VERIFIER_BYTES),
            tenant_id=tenant_id,
            user_id=user_id,
            login_base_url=login_base_url,
            created_at=now,
            expires_at=now + timedelta(seconds=self.ttl_seconds),
        )
        self._entries[entry.state] = entry
        return entry

    def issue_login(
        self, *, login_base_url: str, oauth_app: str = "default"
    ) -> tuple[AuthorizationState, str]:
        """State for signing in with Salesforce, and the nonce only its page holds."""
        issued = self.issue(
            tenant_id=NO_IDENTITY, user_id=NO_IDENTITY, login_base_url=login_base_url
        )
        nonce = secrets.token_urlsafe(STATE_BYTES)
        entry = AuthorizationState(
            **{
                **issued.__dict__,
                "purpose": "login",
                "login_nonce_digest": digest(nonce),
                "oauth_app": oauth_app,
            }
        )
        self._entries[entry.state] = entry
        return entry, nonce

    def pending_login(self, state: str, login_nonce: str) -> bool:
        """A sign-in started by this nonce's page, still at Salesforce."""
        entry = self._entries.get(state)
        return (
            entry is not None
            and not entry.is_expired(datetime.now(UTC))
            and entry.purpose == "login"
            and entry.login_nonce_digest is not None
            and secrets.compare_digest(entry.login_nonce_digest, digest(login_nonce))
        )

    def redeem(self, state: str, *, tenant_id: UUID, user_id: UUID) -> AuthorizationState:
        """Consume a state value exactly once.

        The entry is removed before validation, so a replay of the same value
        finds nothing even if the first attempt is rejected.
        """
        now = datetime.now(UTC)
        self._evict(now)
        entry = self._entries.pop(state, None)
        if entry is None or entry.is_expired(now) or entry.purpose != "connect":
            raise OAuthStateError()
        # The caller completing the flow must be the caller who started it.
        if entry.tenant_id != tenant_id or entry.user_id != user_id:
            raise OAuthStateError()
        return entry

    def redeem_redirect(self, state: str) -> AuthorizationState:
        """Consume state received at the server-owned OAuth redirect URI.

        The authenticated tenant and user were captured when ``issue`` was
        called. Salesforce returns the unpredictable state value directly to
        the fixed backend redirect URI, so the backend can recover that trusted
        identity without depending on a browser ``postMessage`` round trip.
        The value remains short-lived and single-use.
        """
        now = datetime.now(UTC)
        self._evict(now)
        entry = self._entries.pop(state, None)
        if entry is None or entry.is_expired(now):
            raise OAuthStateError()
        return entry

    def _evict(self, now: datetime) -> None:
        for key in [key for key, entry in self._entries.items() if entry.is_expired(now)]:
            del self._entries[key]

    def __len__(self) -> int:
        return len(self._entries)
