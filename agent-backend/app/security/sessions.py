"""Application sessions for "Sign in with Salesforce" (AGENT_AUTH_MODE=salesforce).

A person signs in by logging in to Salesforce. Who they are comes from
Salesforce's identity service, called by the backend with the token it just
obtained, never from the browser. The application identity is derived from
that Salesforce org and user, so every person works in their own org with their
own Salesforce permissions, and two people never share a connection.

The session token is a backend credential only. It is not a Salesforce token,
carries no data, and is kept here only as a SHA-256 digest.

The page that starts a sign-in receives a login nonce that nothing else
ever sees: not the login window, not Salesforce, not the URL. It collects the
result of its sign-in by presenting that nonce with the sign-in's state, so a
login cannot be planted in someone else's browser (login CSRF), and the
result does not depend on the login window being able to reach the page.
"""

import secrets
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from typing import Literal
from uuid import UUID, uuid5

from app.common.errors import ApplicationError

# Fixed forever: changing it would give every Salesforce user a new identity.
IDENTITY_NAMESPACE = UUID("6f1d4a52-3c8e-5b7a-9e21-4d0c8b7a6e35")
SESSION_PREFIX = "sfs_"
RESULT_TTL = timedelta(minutes=5)


class SignInError(ApplicationError):
    """Unknown, expired, collected, or wrong-nonce sign-in: one message for all."""

    status_code = 400
    code = "sign_in_invalid"
    public_message = "This sign-in could not be completed. Select Connect Salesforce again."


class SignInUnavailableError(ApplicationError):
    status_code = 404
    code = "sign_in_disabled"
    public_message = "Sign in with Salesforce is not enabled on this backend."


class SignInOrgError(ApplicationError):
    status_code = 400
    code = "sign_in_org_unknown"
    public_message = "Choose one of the listed Salesforce orgs."


class SignInRequiredError(ApplicationError):
    status_code = 409
    code = "use_sign_in"
    public_message = (
        "This backend signs people in with Salesforce. Use Connect Salesforce to sign in; "
        "each person connects their own org."
    )


def salesforce_identity(org_id: str, user_id: str) -> tuple[UUID, UUID]:
    """Application tenant and user for a Salesforce org and user.

    Salesforce IDs are compared on their case-sensitive 15-character form, so
    the 15- and 18-character spellings of one ID give the same identity.
    """
    org, user = org_id[:15], user_id[:15]
    return (
        uuid5(IDENTITY_NAMESPACE, f"salesforce-org:{org}"),
        uuid5(IDENTITY_NAMESPACE, f"salesforce-user:{org}:{user}"),
    )


def digest(value: str) -> bytes:
    return sha256(value.encode()).digest()


@dataclass(frozen=True)
class Session:
    tenant_id: UUID
    user_id: UUID
    username: str
    expires_at: datetime


class SessionStore:
    """Single-process session store; restarting the backend signs everyone out.

    A multi-instance deployment needs a shared store, as for OAuth state.
    """

    def __init__(self, ttl_seconds: int, max_sessions: int = 10_000) -> None:
        self._ttl = timedelta(seconds=ttl_seconds)
        self._max = max_sessions
        self._sessions: dict[bytes, Session] = {}

    def issue(self, *, tenant_id: UUID, user_id: UUID, username: str) -> tuple[str, Session]:
        now = datetime.now(UTC)
        self._evict(now)
        while len(self._sessions) >= self._max:
            # Sessions exist only after a real Salesforce login; the oldest goes.
            oldest = min(self._sessions, key=lambda key: self._sessions[key].expires_at)
            del self._sessions[oldest]
        token = SESSION_PREFIX + secrets.token_urlsafe(32)
        session = Session(tenant_id, user_id, username, now + self._ttl)
        self._sessions[digest(token)] = session
        return token, session

    def resolve(self, token: str) -> Session | None:
        if not token.startswith(SESSION_PREFIX) or len(token) > 128:
            return None
        key = digest(token)
        session = self._sessions.get(key)
        if session is None:
            return None
        if datetime.now(UTC) >= session.expires_at:
            del self._sessions[key]
            return None
        return session

    def revoke_user(self, tenant_id: UUID, user_id: UUID) -> int:
        """Sign a person out everywhere."""
        keys = [
            key
            for key, session in self._sessions.items()
            if session.tenant_id == tenant_id and session.user_id == user_id
        ]
        for key in keys:
            del self._sessions[key]
        return len(keys)

    def _evict(self, now: datetime) -> None:
        for key in [k for k, s in self._sessions.items() if now >= s.expires_at]:
            del self._sessions[key]

    def __len__(self) -> int:
        return len(self._sessions)


@dataclass(frozen=True)
class SignInResult:
    nonce_digest: bytes
    expires_at: datetime
    status: Literal["working", "done", "failed"] = "working"
    tenant_id: UUID | None = None
    user_id: UUID | None = None
    username: str = ""
    message: str = ""


class SignInResults:
    """What happened to each sign-in, until the page that started it collects it."""

    def __init__(self, max_entries: int = 1_000) -> None:
        self._max = max_entries
        self._entries: dict[bytes, SignInResult] = {}

    def begin(self, state: str, nonce_digest: bytes) -> None:
        """Salesforce redirected back; the backend is finishing the login."""
        now = datetime.now(UTC)
        for key in [k for k, r in self._entries.items() if now >= r.expires_at]:
            del self._entries[key]
        while len(self._entries) >= self._max:
            del self._entries[next(iter(self._entries))]
        self._entries[digest(state)] = SignInResult(nonce_digest, now + RESULT_TTL)

    def succeed(self, state: str, *, tenant_id: UUID, user_id: UUID, username: str) -> None:
        self._settle(state, status="done", tenant_id=tenant_id, user_id=user_id, username=username)

    def fail(self, state: str, message: str) -> None:
        self._settle(state, status="failed", message=message)

    def _settle(self, state: str, **changes: object) -> None:
        key = digest(state)
        entry = self._entries.get(key)
        if entry is not None:
            self._entries[key] = replace(entry, **changes)  # type: ignore[arg-type]

    def collect(self, state: str, login_nonce: str) -> SignInResult | None:
        """The result for its own page only; a finished result is handed out once.

        None: nothing recorded for this state (the login is not back yet, or
        never existed). A wrong nonce discards the result.
        """
        key = digest(state)
        entry = self._entries.get(key)
        if entry is None:
            return None
        if datetime.now(UTC) >= entry.expires_at or not secrets.compare_digest(
            entry.nonce_digest, digest(login_nonce)
        ):
            del self._entries[key]
            raise SignInError()
        if entry.status != "working":
            del self._entries[key]
        return entry
