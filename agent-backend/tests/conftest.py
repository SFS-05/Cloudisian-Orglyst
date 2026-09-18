import secrets
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from pydantic import SecretStr

from app.config.settings import Settings
from app.intelligence.evidence import Evidence, EvidenceSystem
from app.security.tenant import TenantContext


@pytest.fixture
def context():
    return TenantContext(
        tenant_id=uuid4(),
        user_id=uuid4(),
        permissions=frozenset({"agent:chat", "backend:status", "salesforce:limits:read"}),
    )


@pytest.fixture
def settings(context):
    return Settings(
        _env_file=None,
        environment="test",
        auth_mode="development",
        dev_bearer_token=SecretStr(secrets.token_urlsafe(32)),
        dev_tenant_id=context.tenant_id,
        dev_user_id=context.user_id,
    )


@pytest.fixture
def evidence(context):
    return Evidence(
        source_type=EvidenceSystem.SALESFORCE_REST,
        source_identifier="Account.Customer_Tier__c",
        tenant_id=context.tenant_id,
        org_id="00D000000000001",
        connection_id=uuid4(),
        retrieved_at=datetime.now(UTC),
        confidence="high",
        provenance="REST describe, bounded field projection",
        structured_data={"api_name": "Customer_Tier__c"},
    )
