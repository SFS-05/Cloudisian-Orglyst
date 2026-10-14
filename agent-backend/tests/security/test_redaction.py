import json
import logging
import sys
from uuid import uuid4

import pytest

from app.common.logging import AuditEvent, SafeJSONFormatter
from app.security.secrets import redact, redact_text


@pytest.mark.parametrize(
    "key",
    [
        "access_token",
        "refreshToken",
        "sessionId",
        "client-secret",
        "API_KEY",
        "Authorization",
        "Set-Cookie",
        "password",
        "email",
        "privateKey",
        "nested_session_id",
    ],
)
def test_sensitive_keys_redacted_recursively(key):
    value = redact({"records": [{key: "secret-value", "safe": "retained"}]})
    assert "secret-value" not in json.dumps(value)
    assert "retained" in json.dumps(value)


@pytest.mark.parametrize(
    "value",
    [
        "Bearer private-token",
        "access_token=private-token",
        "client_secret:private-token",
        "00D000000000001!private-token",
        "sk-private-token",
        "eyJheader.payload.signature",
    ],
)
def test_known_credentials_redacted_in_text(value):
    assert value not in redact_text(value)


def test_formatter_drops_arbitrary_message_args_and_traceback():
    try:
        raise ValueError("private-token")
    except ValueError:
        record = logging.LogRecord(
            "httpx", logging.ERROR, "", 0, "private-token %s", ("secret",), sys.exc_info()
        )
    rendered = SafeJSONFormatter().format(record)
    assert "private-token" not in rendered and "secret" not in rendered
    event = AuditEvent(
        request_id=uuid4(),
        trace_id=uuid4(),
        operation="chat",
        duration_ms=5,
        status=200,
    )
    record.audit_event = event
    payload = json.loads(SafeJSONFormatter().format(record))
    assert payload["request_id"] == str(event.request_id)
    assert payload["operation"] == "chat"
