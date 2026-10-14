"""Extension mode: no OAuth, no client credentials, and no Salesforce credential here.

The extension opens a session for the org its browser is logged in to; every
Salesforce request a question needs comes back to it as data, it makes the
request with its own session, and posts back Salesforce's answer.
"""

import json

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

import app.main as main_module
from app.agent.answers import AgentAnswer
from app.agent.guardrails import ExecutionBudget
from app.config.settings import Settings
from app.llm.models import ModelStatus
from app.main import create_app

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
IDENTITY = {
    "org_id": "00D000000000001",
    "user_id": "005000000000001",
    "username": "ada@example.com",
    "display_name": "Ada",
    "instance_url": "https://example.my.salesforce.com",
}


class NoModel:
    async def diagnostics(self) -> ModelStatus:
        return ModelStatus()


class QueryingAssistant:
    """Stands in for the model: answers with one reviewed tool, as the Agent does."""

    def __init__(self) -> None:
        self.questions: list[str] = []

    async def answer(
        self, *, context, question, conversation_id, record, capabilities, request_id, trace_id
    ):
        self.questions.append(question)
        prepared = await capabilities.prepare(context, record)
        found = await prepared.executor.execute(
            context,
            "sf_query",
            {"q": "SELECT Id, Name FROM Account WHERE Name != null LIMIT 2"},
            ExecutionBudget(2, 2),
            connection_id=record.connection_id,
        )
        return AgentAnswer(
            status="complete",
            answer=f"{found.status.value} {json.dumps(found.data, default=str)}",
            request_id=request_id,
            trace_id=trace_id,
        )


@pytest.fixture
def settings() -> Settings:
    return Settings(
        _env_file=None,
        environment="test",
        auth_mode="extension",
        salesforce_provider="browser",
        extension_origins=(ORIGIN,),
        llm_provider="ollama",
        llm_model="test-model",
    )


@pytest.fixture
def client(settings, monkeypatch):
    monkeypatch.setattr(main_module, "create_provider", lambda *_: NoModel())
    with TestClient(create_app(settings)) as test_client:
        yield test_client


def open_session(client, identity=IDENTITY, origin=ORIGIN):
    return client.post("/api/v1/auth/extension/session", json=identity, headers={"Origin": origin})


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_settings_keep_extension_sessions_local_and_paired_with_the_browser():
    with pytest.raises(ValidationError):
        Settings(_env_file=None, auth_mode="extension", extension_origins=(ORIGIN,))
    with pytest.raises(ValidationError):
        Settings(_env_file=None, salesforce_provider="browser")
    with pytest.raises(ValidationError):
        Settings(_env_file=None, auth_mode="extension", salesforce_provider="browser")
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            environment="production",
            auth_mode="extension",
            salesforce_provider="browser",
            extension_origins=(ORIGIN,),
        )


def test_mode_tells_the_extension_to_open_its_own_session(client):
    assert client.get("/api/v1/auth/salesforce/mode").json()["auth_mode"] == "extension"
    # Sign in with Salesforce is not offered: there is no login app to use.
    assert client.post("/api/v1/auth/salesforce/login").status_code == 404


def test_only_the_allowed_extension_gets_a_session(client):
    assert open_session(client, origin="https://evil.example.com").status_code == 403
    assert open_session(client, origin="").status_code == 403
    bad_host = {**IDENTITY, "instance_url": "https://evil.example.com"}
    assert open_session(client, identity=bad_host).status_code == 422

    opened = open_session(client)
    assert opened.status_code == 200
    body = opened.json()
    assert body["status"] == "signed_in"
    assert body["session_token"].startswith("sfs_")
    assert body["username"] == "ada@example.com"


def test_a_question_sends_its_salesforce_request_to_the_extension(client):
    assistant = QueryingAssistant()
    client.app.state.assistant = assistant
    token = open_session(client).json()["session_token"]

    step = client.post(
        "/api/v1/agent/chat", json={"message": "Show accounts"}, headers=bearer(token)
    )
    assert step.status_code == 200, step.text
    calls = step.json()
    assert calls["status"] == "salesforce_calls"
    assert calls["instance_url"] == "https://example.my.salesforce.com"
    [call] = calls["calls"]
    assert call["method"] == "GET" and call["write"] is False
    assert call["path"].startswith("/services/data/v66.0/query?q=SELECT%20Id%2C%20Name")
    assert "Authorization" not in step.text and "Bearer" not in step.text

    rows = {
        "totalSize": 1,
        "done": True,
        "records": [
            {"attributes": {"type": "Account"}, "Id": "001000000000001AAA", "Name": "Acme"}
        ],
    }
    answer = client.post(
        f"/api/v1/agent/runs/{calls['run_id']}/results",
        json={"results": [{"id": call["id"], "status": 200, "body": rows}]},
        headers=bearer(token),
    )
    assert answer.status_code == 200, answer.text
    assert answer.json()["status"] == "complete"
    assert "Acme" in answer.json()["answer"]
    assert assistant.questions == ["Show accounts"]

    # The run ended with its answer; it cannot be advanced again.
    again = client.post(
        f"/api/v1/agent/runs/{calls['run_id']}/results", json={"results": []}, headers=bearer(token)
    )
    assert again.status_code == 404


def test_another_session_cannot_answer_someone_elses_run(client):
    client.app.state.assistant = QueryingAssistant()
    owner = open_session(client).json()["session_token"]
    # The same org and user, claimed again: still a different identity.
    intruder = open_session(client).json()["session_token"]
    calls = client.post(
        "/api/v1/agent/chat", json={"message": "Show accounts"}, headers=bearer(owner)
    ).json()
    forged = client.post(
        f"/api/v1/agent/runs/{calls['run_id']}/results",
        json={"results": [{"id": calls["calls"][0]["id"], "status": 200, "body": {}}]},
        headers=bearer(intruder),
    )
    assert forged.status_code == 404
    assert (
        client.post(
            f"/api/v1/agent/runs/{calls['run_id']}/results", json={"results": []}, headers={}
        ).status_code
        == 401
    )


def test_large_salesforce_answers_fit_but_only_on_the_results_route(client, settings):
    client.app.state.assistant = QueryingAssistant()
    token = open_session(client).json()["session_token"]
    calls = client.post(
        "/api/v1/agent/chat", json={"message": "Show accounts"}, headers=bearer(token)
    ).json()
    # Beyond the general request limit, within the relay's own.
    big = {
        "totalSize": 1,
        "done": True,
        "records": [{"Id": "001000000000001AAA", "Name": "x" * 100_000}],
    }
    assert len(json.dumps(big)) > settings.max_request_body_bytes
    relayed = client.post(
        f"/api/v1/agent/runs/{calls['run_id']}/results",
        json={"results": [{"id": calls["calls"][0]["id"], "status": 200, "body": big}]},
        headers=bearer(token),
    )
    assert relayed.status_code == 200, relayed.text
    too_big = client.post(
        "/api/v1/agent/chat", json={"message": "x" * 100_000}, headers=bearer(token)
    )
    assert too_big.status_code == 413


def test_sign_out_ends_the_session_and_forgets_the_org(client):
    token = open_session(client).json()["session_token"]
    assert client.post("/api/v1/auth/extension/logout", headers=bearer(token)).json() == {
        "disconnected": 1
    }
    assert (
        client.post("/api/v1/agent/chat", json={"message": "hi"}, headers=bearer(token)).status_code
        == 401
    )
