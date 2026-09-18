from fastapi.testclient import TestClient

from app.main import create_app
from app.persistence.database import Base, Database


async def test_database_lifecycle_and_explicit_tenant(context):
    database = Database("sqlite+aiosqlite:///:memory:")
    try:
        assert await database.ready()
        async with database.session(context) as session:
            assert session.context == context
        assert not Base.metadata.tables
    finally:
        await database.close()


def test_optional_unavailable_llm_does_not_block_readiness(settings):
    class Unavailable:
        from app.llm.models import LLMCapabilities

        capabilities = LLMCapabilities(provider="ollama", model="test-model")

        async def ready(self):
            return False

    with TestClient(create_app(settings)) as client:
        # TestClient.app is typed as the bare ASGI callable; .state exists at runtime.
        client.app.state.llm = Unavailable()  # type: ignore[attr-defined]
        response = client.get("/ready")
        assert response.status_code == 200
        assert response.json()["dependencies"]["llm"] == {
            "status": "unavailable",
            "required": False,
        }


def test_configured_unavailable_database_marks_not_ready(settings):
    class Unavailable:
        async def ready(self):
            return False

    with TestClient(create_app(settings)) as client:
        # TestClient.app is typed as the bare ASGI callable; .state exists at runtime.
        client.app.state.database = Unavailable()  # type: ignore[attr-defined]
        response = client.get("/ready")
        assert response.status_code == 503
        assert response.json()["dependencies"]["database"] == {
            "status": "unavailable",
            "required": True,
        }
        assert client.get("/health").status_code == 200
