"""Salesforce OAuth 2.0 authorization code flow with PKCE.

Targets the External Client App model Salesforce directs new integrations to.
The web server flow with PKCE is used rather than user-agent/implicit: the
authorization code is redeemed server-side, so no token material ever reaches
the browser, and PKCE binds the redemption to the request that started it even
if the code is intercepted at the redirect.

This module owns authorization only. It performs no REST, Tooling or Metadata
work — that boundary belongs to Phase 3.
"""

import asyncio
from base64 import urlsafe_b64encode
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from urllib.parse import urlencode, urlsplit

import httpx
from pydantic import SecretStr

from app.common.errors import ApplicationError
from app.config.settings import Settings
from app.salesforce.connection_models import SalesforceIdentity, StoredCredentials

# Salesforce omits expires_in on some responses; assume a short life and let
# refresh correct it rather than treating the token as long-lived.
DEFAULT_TOKEN_LIFETIME = timedelta(minutes=15)


class OAuthConfigurationError(ApplicationError):
    status_code = 503
    code = "oauth_not_configured"
    public_message = "Salesforce authorization is not configured on this server."


class OAuthExchangeError(ApplicationError):
    """Token endpoint refused the grant.

    Salesforce's `error_description` can echo submitted values, so it is never
    forwarded to the caller and never logged.
    """

    status_code = 400
    code = "oauth_exchange_failed"
    public_message = "Salesforce did not authorize this connection."


class OAuthDeniedError(ApplicationError):
    status_code = 400
    code = "oauth_denied"
    public_message = "Authorization was denied."


class OAuthRefreshError(ApplicationError):
    status_code = 401
    code = "oauth_refresh_failed"
    public_message = "The Salesforce connection must be authorized again."


def code_challenge_of(verifier: str) -> str:
    """S256 challenge. Salesforce rejects `plain`, and so do we by never using it."""
    digest = sha256(verifier.encode("ascii")).digest()
    return urlsafe_b64encode(digest).decode("ascii").rstrip("=")


class SalesforceAuthService:
    """Builds authorization URLs and redeems, refreshes and revokes grants."""

    def __init__(self, client: httpx.AsyncClient, settings: Settings) -> None:
        self._client = client
        self._settings = settings

    def _require_config(self) -> tuple[str, SecretStr, str]:
        client_id = self._settings.salesforce_client_id
        client_secret = self._settings.salesforce_client_secret
        redirect_uri = self._settings.salesforce_redirect_uri
        if not client_id or not client_secret or not redirect_uri:
            raise OAuthConfigurationError()
        return client_id, client_secret, redirect_uri

    def configured(self) -> bool:
        return bool(
            self._settings.salesforce_client_id
            and self._settings.salesforce_client_secret
            and self._settings.salesforce_redirect_uri
            and self._settings.token_encryption_key
        )

    def authorization_url(self, *, state: str, code_verifier: str, login_base_url: str) -> str:
        client_id, _, redirect_uri = self._require_config()
        query = urlencode(
            {
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "state": state,
                "scope": self._settings.salesforce_scopes,
                "code_challenge": code_challenge_of(code_verifier),
                "code_challenge_method": "S256",
            }
        )
        return f"{login_base_url}/services/oauth2/authorize?{query}"

    async def exchange_code(
        self, *, code: str, code_verifier: str, login_base_url: str
    ) -> tuple[StoredCredentials, SalesforceIdentity]:
        client_id, client_secret, redirect_uri = self._require_config()
        payload = {
            "grant_type": "authorization_code",
            "code": code,
            "client_id": client_id,
            "client_secret": client_secret.get_secret_value(),
            "redirect_uri": redirect_uri,
            "code_verifier": code_verifier,
        }
        data = await self._post_token(login_base_url, payload, OAuthExchangeError)
        credentials = self._credentials_of(data, previous_refresh=None)
        identity = await self._identity_of(data, credentials)
        return credentials, identity

    async def refresh(self, *, refresh_token: SecretStr, login_base_url: str) -> StoredCredentials:
        client_id, client_secret, _ = self._require_config()
        payload = {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token.get_secret_value(),
            "client_id": client_id,
            "client_secret": client_secret.get_secret_value(),
        }
        data = await self._post_token(login_base_url, payload, OAuthRefreshError)
        # Salesforce usually omits refresh_token on refresh; carry the existing
        # one forward so a rotation-free response does not silently drop it.
        return self._credentials_of(data, previous_refresh=refresh_token)

    async def revoke(self, *, token: SecretStr, login_base_url: str) -> bool:
        """Best-effort revocation at Salesforce.

        A failure here does not block local disconnection: the local record and
        sealed material are removed regardless, so the credential stops being
        usable by this backend either way.
        """
        try:
            async with asyncio.timeout(self._settings.salesforce_timeout_seconds):
                response = await self._client.post(
                    f"{login_base_url}/services/oauth2/revoke",
                    data={"token": token.get_secret_value()},
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    timeout=self._settings.salesforce_timeout_seconds,
                    follow_redirects=False,
                )
            return response.status_code == 200
        except (httpx.HTTPError, TimeoutError):
            return False

    # --- internals ---------------------------------------------------------

    async def _post_token(
        self, login_base_url: str, payload: dict[str, str], failure: type[ApplicationError]
    ) -> dict[str, object]:
        try:
            async with asyncio.timeout(self._settings.salesforce_timeout_seconds):
                response = await self._client.post(
                    f"{login_base_url}/services/oauth2/token",
                    data=payload,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    timeout=self._settings.salesforce_timeout_seconds,
                    follow_redirects=False,
                )
        except (httpx.HTTPError, TimeoutError):
            raise failure() from None
        if response.status_code != 200:
            # invalid_grant, invalid_client, expired code — all one outcome to
            # the caller. The body is not read into the error.
            raise failure()
        try:
            body = response.json()
        except ValueError:
            raise failure() from None
        if not isinstance(body, dict) or "access_token" not in body:
            raise failure()
        return body

    def _credentials_of(
        self, data: dict[str, object], previous_refresh: SecretStr | None
    ) -> StoredCredentials:
        now = datetime.now(UTC)
        access = data.get("access_token")
        if not isinstance(access, str) or not access:
            raise OAuthExchangeError()
        refresh_raw = data.get("refresh_token")
        refresh = (
            SecretStr(refresh_raw)
            if isinstance(refresh_raw, str) and refresh_raw
            else previous_refresh
        )
        expires_in = data.get("expires_in")
        lifetime = (
            timedelta(seconds=int(expires_in))
            if isinstance(expires_in, int | str) and str(expires_in).isdigit()
            else DEFAULT_TOKEN_LIFETIME
        )
        return StoredCredentials(
            access_token=SecretStr(access),
            refresh_token=refresh,
            issued_at=now,
            expires_at=now + lifetime,
        )

    async def _identity_of(
        self, data: dict[str, object], credentials: StoredCredentials
    ) -> SalesforceIdentity:
        """Resolve identity from Salesforce, never from anything client-supplied.

        The token response carries an `id` URL; it is fetched with the freshly
        issued access token so org and user come from Salesforce itself.
        """
        identity_url = data.get("id")
        instance_url = data.get("instance_url")
        if not isinstance(identity_url, str) or not isinstance(instance_url, str):
            raise OAuthExchangeError()
        if not self._is_salesforce_identity_url(identity_url):
            # Defends the identity fetch against a redirected or spoofed `id`.
            raise OAuthExchangeError()
        try:
            async with asyncio.timeout(self._settings.salesforce_timeout_seconds):
                response = await self._client.get(
                    identity_url,
                    headers={
                        "Authorization": f"Bearer {credentials.access_token.get_secret_value()}"
                    },
                    timeout=self._settings.salesforce_timeout_seconds,
                    follow_redirects=False,
                )
        except (httpx.HTTPError, TimeoutError):
            raise OAuthExchangeError() from None
        if response.status_code != 200:
            raise OAuthExchangeError()
        try:
            body = response.json()
        except ValueError:
            raise OAuthExchangeError() from None
        if not isinstance(body, dict):
            raise OAuthExchangeError()
        try:
            return SalesforceIdentity(
                org_id=str(body.get("organization_id", "")),
                user_id=str(body.get("user_id", "")),
                username=str(body.get("username", "")),
                display_name=str(body.get("display_name", ""))[:255],
                instance_url=instance_url,
            )
        except ValueError:
            raise OAuthExchangeError() from None

    @staticmethod
    def _is_salesforce_identity_url(value: str) -> bool:
        url = urlsplit(value)
        host = url.hostname or ""
        return (
            url.scheme == "https"
            and not url.username
            and not url.password
            and url.port in {None, 443}
            and (
                host in {"login.salesforce.com", "test.salesforce.com"}
                or host.endswith((".my.salesforce.com", ".my.salesforce.mil"))
            )
        )
