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
import logging
import re
from base64 import urlsafe_b64encode
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from urllib.parse import urlencode, urlsplit

import httpx
from pydantic import SecretStr

from app.common.errors import ApplicationError, FailureKind
from app.config.settings import SalesforceOrgApp, Settings
from app.salesforce.connection_models import SalesforceIdentity, StoredCredentials

# Salesforce omits expires_in on some responses; assume a short life and let
# refresh correct it rather than treating the token as long-lived.
DEFAULT_TOKEN_LIFETIME = timedelta(minutes=15)


logger = logging.getLogger("salesforce.oauth")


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

    def __init__(self, message: str | None = None) -> None:
        super().__init__(message or self.public_message)
        if message:
            # What Salesforce said and what to do about it (see denied_message).
            self.public_message = message


class OAuthRefreshError(ApplicationError):
    status_code = 401
    code = "oauth_refresh_failed"
    public_message = "The Salesforce connection must be authorized again."
    failure = FailureKind.AUTH_FAILURE

    def __init__(self, reason: str | None = None) -> None:
        super().__init__(self.public_message)
        # Salesforce's OAuth error code ("invalid_grant"): a fixed vocabulary,
        # never a token or a response body.
        self.reason = reason


class OAuthUnavailableError(ApplicationError):
    """The login service could not be reached or failed: transient, the grant is intact."""

    status_code = 503
    code = "oauth_unavailable"
    public_message = "Salesforce's login service could not be reached. Retry in a moment."
    failure = FailureKind.MCP_TRANSPORT_FAILURE


def code_challenge_of(verifier: str) -> str:
    """S256 challenge. Salesforce rejects `plain`, and so do we by never using it."""
    digest = sha256(verifier.encode("ascii")).digest()
    return urlsafe_b64encode(digest).decode("ascii").rstrip("=")


class SalesforceAuthService:
    """Builds authorization URLs and redeems, refreshes and revokes grants."""

    def __init__(self, client: httpx.AsyncClient, settings: Settings) -> None:
        self._client = client
        self._settings = settings

    def _require_config(self, app: SalesforceOrgApp | None = None) -> tuple[str, SecretStr, str]:
        if app is not None:
            # Every org's app redirects to this backend's one callback URL.
            if not self._settings.salesforce_redirect_uri:
                raise OAuthConfigurationError()
            return app.client_id, app.client_secret, self._settings.salesforce_redirect_uri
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

    def authorization_url(
        self,
        *,
        state: str,
        code_verifier: str,
        login_base_url: str,
        login_hint: str | None = None,
        app: SalesforceOrgApp | None = None,
    ) -> str:
        client_id, _, redirect_uri = self._require_config(app)
        hint = login_hint if login_hint and _USERNAME.fullmatch(login_hint) else None
        extra: dict[str, str] = (
            # Re-authorizing a known account: ask for exactly that account,
            # even if the browser holds another Salesforce session.
            {"login_hint": hint, "prompt": "login"}
            if hint
            # Otherwise let the user choose, instead of silently reusing one.
            else {"prompt": "select_account"}
        )
        query = urlencode(
            {
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "state": state,
                "scope": self._settings.salesforce_scopes,
                "code_challenge": code_challenge_of(code_verifier),
                "code_challenge_method": "S256",
                **extra,
            }
        )
        return f"{login_base_url}/services/oauth2/authorize?{query}"

    async def exchange_code(
        self,
        *,
        code: str,
        code_verifier: str,
        login_base_url: str,
        app: SalesforceOrgApp | None = None,
    ) -> tuple[StoredCredentials, SalesforceIdentity]:
        client_id, client_secret, redirect_uri = self._require_config(app)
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

    async def refresh(
        self,
        *,
        refresh_token: SecretStr,
        login_base_url: str,
        app: SalesforceOrgApp | None = None,
    ) -> StoredCredentials:
        client_id, client_secret, _ = self._require_config(app)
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
            # Nothing was refused: a refresh that could not be *sent* must not
            # end the grant.
            if failure is OAuthRefreshError:
                raise OAuthUnavailableError() from None
            raise failure() from None
        if response.status_code != 200:
            if failure is OAuthRefreshError and response.status_code >= 500:
                raise OAuthUnavailableError()
            reason = _oauth_error_code(response)
            # Only the status and Salesforce's error code are logged; no token,
            # no request, no response body.
            logger.warning(
                "Salesforce OAuth token endpoint refused the request",
                extra={"oauth_status": response.status_code, "oauth_error": reason},
            )
            if failure is OAuthRefreshError:
                raise OAuthRefreshError(reason)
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


def _oauth_error_code(response: httpx.Response) -> str | None:
    """Salesforce's `error` field ("invalid_grant") when it is a plain code."""
    try:
        body = response.json()
    except ValueError:
        return None
    code = body.get("error") if isinstance(body, dict) else None
    return code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,40}", code) else None


_ERROR_CODE = re.compile(r"[A-Za-z0-9_.\-]{1,64}")
# A Salesforce username is shaped like an email address.
_USERNAME = re.compile(r"[^\s@<>\"']{1,64}@[^\s@<>\"']{1,190}\.[A-Za-z0-9-]{2,24}")


def denied_message(
    error: str | None,
    description: str | None,
    redirect_uri: str | None = None,
    known_username: str | None = None,
    install_url: str | None = None,
    org_label: str | None = None,
) -> str:
    """Salesforce's refusal of a login, in words that say what to do next.

    `error` and `error_description` come from Salesforce's redirect. They are
    reduced to a code and one line of plain text (no markup); no token exists
    at this point.
    """
    code = error if error and _ERROR_CODE.fullmatch(error) else "unknown_error"
    detail = re.sub(r"[<>\"'`]", "", " ".join((description or "").split()))[:300]
    said = f"{code}: {detail}" if detail else code
    text = f"{code} {detail}".lower()
    logger.warning("Salesforce refused the authorization", extra={"oauth_error": code})
    if re.search(r"cross[- ]org", text) and org_label:
        # Several orgs are set up and the person picked another org's app.
        label = re.sub(r"[<>\"'`]", "", org_label)[:60]
        return (
            f"You chose {label}, but the account you logged in with belongs to a "
            "different Salesforce org. Choose your own org in the list and connect again. "
            "If your org is not listed, its Salesforce admin needs to set it up for this "
            "app first."
        )
    if re.search(r"cross[- ]org", text):
        known = known_username if known_username and _USERNAME.fullmatch(known_username) else None
        if install_url:
            # The app is packaged: the fix is an install in the user's own org.
            meanwhile = f" Until then, log in as {known}." if known else ""
            return (
                "The account you logged in with belongs to a Salesforce org that has not "
                "installed this app. A Salesforce admin of that org can install it from "
                f"{install_url}, then allow users in the app's policies and turn on MCP "
                f"Servers in Setup. After that, connect again.{meanwhile}"
            )
        who = f"log in as {known}" if known else "log in with a user of that org"
        return (
            "The account you logged in with belongs to a different Salesforce org, and this "
            "app's External Client App accepts only users of the org it was created in. "
            f"Connect again and {who}. To connect another org, that org needs its own "
            "External Client App, or this one packaged and installed there."
        )
    if code == "access_denied" and re.search(r"end-user denied|user denied", text):
        return (
            "You chose Deny on Salesforce's approval screen, so nothing was connected. "
            "Select Reconnect Salesforce and choose Allow."
        )
    if re.search(r"not_found|not found|invalid_client|not installed|inactive", text):
        return (
            f"Salesforce says this app is not available to the user you logged in with ({said}). "
            "The app (an External Client App) is set up in the org you connected first; a user "
            "from a different org can connect only if the app is installed in that org. Log in "
            "with a user of the original org, or install the app in the other org."
        )
    if "redirect_uri" in text:
        return (
            f"Salesforce rejected the callback URL ({said}). In the External Client App, the "
            f"callback URL must be exactly {redirect_uri or 'the backend callback URL'}."
        )
    if "scope" in text:
        return (
            f"Salesforce rejected the requested permissions ({said}). In the External Client "
            "App's OAuth settings, enable the scopes this backend requests."
        )
    if code == "access_denied" or re.search(r"approv|admin|permitted|not allowed", text):
        return (
            f"Salesforce did not allow this user to use the app ({said}). An admin can allow "
            "it in Setup → External Client App Manager → the app → Policies → OAuth Policies "
            "(Permitted Users), or by assigning the user a permission set that includes the "
            "app. Or log in with the user you connected before."
        )
    return f"Salesforce did not complete the login ({said})."
