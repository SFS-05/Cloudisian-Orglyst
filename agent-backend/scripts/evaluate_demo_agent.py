"""REAL calls an already running authenticated backend; TEST uses synthetic data only."""

import argparse
import asyncio
import json
import os
import re
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.conversation import ConversationStore  # noqa: E402
from app.agent.runtime import AgentRuntime  # noqa: E402
from app.config.settings import Settings  # noqa: E402
from tests.mcp_support import MockOllama, setup_mcp  # noqa: E402

QUESTIONS = (
    "What fields does the Account object have?",
    "Which Opportunities are currently open?",
    "Describe the Contact object and its Account relationship.",
)
BACKEND_ROOT = Path(__file__).resolve().parents[1]


def development_token(env_file: Path | None = None) -> str:
    """Use an explicit process value first, then the backend's ignored local config."""
    token = os.getenv("AGENT_DEV_BEARER_TOKEN", "").strip()
    if token:
        return token
    try:
        settings = Settings(_env_file=env_file or BACKEND_ROOT / ".env")
    except ValidationError as error:
        raise SystemExit(
            "The backend .env is invalid. Run the backend configuration checks and correct it."
        ) from error
    if (
        settings.environment != "production"
        and settings.auth_mode == "development"
        and settings.dev_bearer_token
    ):
        return settings.dev_bearer_token.get_secret_value()
    return ""


def report(question: str, answer: dict[str, Any], elapsed: float, mode: str) -> None:
    print(
        json.dumps(
            {
                "mode": mode,
                "question": question,
                "model": answer.get("model", {}).get("model"),
                "tool_selection": [t.get("tool") for t in answer.get("tool_history", [])],
                "mcp_tools": [t.get("mcp_tool") for t in answer.get("tool_history", [])],
                "execution_steps": [
                    {"status": t.get("status"), "duration_ms": t.get("duration_ms")}
                    for t in answer.get("tool_history", [])
                ],
                "evidence_count": len(answer.get("evidence", [])),
                "status": answer.get("status"),
                "answer": answer.get("answer"),
                "backend_timing_ms": answer.get("timing", {}).get("backend_ms"),
                "model_timing_ms": answer.get("timing", {}).get("model_ms"),
                "mcp_timing_ms": answer.get("timing", {}).get("mcp_ms"),
                "latency_seconds": round(elapsed, 2),
            },
            ensure_ascii=False,
        )
    )


async def test_mode() -> None:
    # Only this explicit mode imports and runs the synthetic server/LLM.
    settings, context, record, server, provider = await setup_mcp()
    plans = (
        [("sf_schema", {"object-name": "Account"})],
        [
            ("sf_schema", {"object-name": "Opportunity"}),
            (
                "sf_query",
                {"query": "SELECT Id, Name FROM Opportunity WHERE IsClosed = false LIMIT 10"},
            ),
        ],
        [("sf_schema", {"object-name": "Contact"})],
    )
    for question, calls in zip(QUESTIONS, plans, strict=True):
        prepared = await provider.prepare(context, record)
        mock = MockOllama(calls)
        if "Contact object" in question:
            mock.final = None
            server.result = {
                "object": "Contact",
                "fields": [{"name": "AccountId", "type": "reference", "referenceTo": ["Account"]}],
            }
        else:
            server.result = (
                {"object": "Account", "fields": [{"name": "Name", "type": "string"}]}
                if "fields" in question
                else {"records": [{"Id": "001000000000001", "Name": "TEST ONLY Acme"}]}
            )
        started = time.monotonic()
        async with httpx.AsyncClient(transport=httpx.MockTransport(mock.handle)) as http:
            runtime = AgentRuntime(
                mock.provider(http), prepared.executor, settings, ConversationStore()
            )
            answer = await runtime.run(context, record, question, None, uuid4(), uuid4())
        report(question, answer.model_dump(mode="json"), time.monotonic() - started, "TEST")
    print("TEST MODE: synthetic Salesforce responses; no real-org claim.")


GENERAL_TARGET_SECONDS = 10.0
SALESFORCE_TARGET_SECONDS = 15.0


def _queries(answer: dict[str, Any]) -> list[str]:
    return [
        str(trace.get("arguments", {}).get("query", "")) for trace in answer.get("tool_history", [])
    ]


def _verified(answer: dict[str, Any]) -> list[str]:
    problems = []
    if not answer.get("salesforce_queried"):
        problems.append("Salesforce was not queried")
    if not answer.get("evidence"):
        problems.append("no evidence")
    if answer.get("status") not in {"complete", "partial"}:
        problems.append(f"status {answer.get('status')}")
    return problems


def _intent(answer: dict[str, Any], expected: str) -> list[str]:
    return [] if answer.get("intent") == expected else [f"intent {answer.get('intent')}"]


def check_fields(answer: dict[str, Any]) -> list[str]:
    text = str(answer.get("answer", ""))
    problems = _intent(answer, "SALESFORCE_SCHEMA") + _verified(answer)
    for field in ("`Id`", "`Name`"):
        if field not in text:
            problems.append(f"missing field {field}")
    # The original defect: object names presented as the field list.
    if all(f"`{name}`" in text for name in ("Contact", "Lead", "Opportunity")):
        problems.append("object names listed as fields")
    return problems


def check_summary(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_OBJECT_SUMMARY") + _verified(answer)
    if "Fields:" not in str(answer.get("answer", "")):
        problems.append("no verified field count")
    return problems


def check_first_ten(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_RECORD_QUERY") + _verified(answer)
    if not any("FROM Account" in q and q.endswith("LIMIT 10") for q in _queries(answer)):
        problems.append("no bounded Account query with LIMIT 10")
    if answer.get("status") == "clarification":
        problems.append("asked for clarification")
    return problems


def check_count(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_AGGREGATION") + _verified(answer)
    if not any("COUNT(Id)" in q and "FROM Account" in q for q in _queries(answer)):
        problems.append("no COUNT query on Account")
    if not re.search(r"\*\*\d+\*\*", str(answer.get("answer", ""))):
        problems.append("no verified count in the answer")
    return problems


def check_search(answer: dict[str, Any]) -> list[str]:
    return _intent(answer, "SALESFORCE_SEARCH") + _verified(answer)


def check_related(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_RELATIONSHIP") + _verified(answer)
    if not any("FROM Account" in q for q in _queries(answer)):
        problems.append("Account was not resolved first")
    return problems


def check_open_opportunities(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_RECORD_QUERY") + _verified(answer)
    if not any("FROM Opportunity" in q and "IsClosed = false" in q for q in _queries(answer)):
        problems.append("no open-Opportunity filter")
    return problems


def check_general(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "GENERAL")
    if answer.get("salesforce_queried") or answer.get("tool_history"):
        problems.append("Salesforce was called for a general question")
    if answer.get("status") != "complete" or not answer.get("answer"):
        problems.append(f"status {answer.get('status')}")
    return problems


def check_follow_up_fields(answer: dict[str, Any]) -> list[str]:
    return check_fields(answer)


def check_follow_up_contacts(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_RELATIONSHIP") + _verified(answer)
    return problems


def check_follow_up_count(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_AGGREGATION") + _verified(answer)
    if not any(
        "COUNT(Id)" in q and "FROM Contact" in q and "AccountId IN" in q for q in _queries(answer)
    ):
        problems.append("the count was not scoped to the Account's Contacts")
    return problems


# --- record actions: preview -> confirm -> verified change ---------------------------

DEMO_RECORD = "AI Agent Demo Test"
CONFIRM = "<confirm pending action>"


def _tools(answer: dict[str, Any]) -> list[str]:
    return [f"{t.get('tool')}:{t.get('status')}" for t in answer.get("tool_history", [])]


def _preview(answer: dict[str, Any], intent: str, risk: str) -> list[str]:
    problems = _intent(answer, intent)
    pending = answer.get("pending_action") or {}
    if answer.get("status") != "confirmation_required" or not pending:
        problems.append(f"no confirmation preview (status {answer.get('status')})")
        return problems
    if pending.get("risk") != risk:
        problems.append(f"risk {pending.get('risk')}, expected {risk}")
    if DEMO_RECORD not in str(pending.get("target", "")):
        problems.append(f"target {pending.get('target')!r}")
    if any(t.split(":")[0] in {"sf_create", "sf_update", "sf_delete"} for t in _tools(answer)):
        problems.append("a write ran before confirmation")
    return problems


def check_create_preview(answer: dict[str, Any]) -> list[str]:
    problems = _preview(answer, "SALESFORCE_CREATE_RECORD", "WRITE")
    warnings = (answer.get("pending_action") or {}).get("warnings") or []
    if any("already exist" in str(w) for w in warnings):
        problems.append("a previous run left an existing record: " + str(warnings[0])[:160])
    return problems


def check_created(answer: dict[str, Any]) -> list[str]:
    problems = _verified(answer)
    text = str(answer.get("answer", ""))
    if "sf_create:success" not in _tools(answer):
        problems.append("sf_create did not succeed")
    if "created successfully" not in text or not re.search(r"`001[A-Za-z0-9]{15}`", text):
        problems.append("no created record Id")
    if not any(f"Name = '{DEMO_RECORD}'" in q and "WHERE Id = '" in q for q in _queries(answer)):
        problems.append("the new record was not read back")
    return problems


def check_update_preview(answer: dict[str, Any]) -> list[str]:
    problems = _preview(answer, "SALESFORCE_UPDATE_RECORD", "WRITE")
    changes = " ".join((answer.get("pending_action") or {}).get("changes") or [])
    if "9999999999" not in changes:
        problems.append(f"changes {changes!r}")
    return problems


def check_updated(answer: dict[str, Any]) -> list[str]:
    problems = _verified(answer)
    if "sf_update:success" not in _tools(answer):
        problems.append("sf_update did not succeed")
    if not any("Phone = '9999999999'" in q and "WHERE Id = '" in q for q in _queries(answer)):
        problems.append("the new phone value was not read back")
    return problems


def check_delete_preview(answer: dict[str, Any]) -> list[str]:
    return _preview(answer, "SALESFORCE_DELETE_RECORD", "DESTRUCTIVE")


def check_deleted(answer: dict[str, Any]) -> list[str]:
    problems = _verified(answer)
    if "sf_delete:success" not in _tools(answer):
        problems.append("sf_delete did not succeed")
    if "deleted successfully" not in str(answer.get("answer", "")):
        problems.append("deletion not confirmed")
    if not any(q.startswith("SELECT Id FROM Account WHERE Id = '") for q in _queries(answer)):
        problems.append("no read-back proving the record is gone")
    return problems


def check_platform_unavailable(answer: dict[str, Any]) -> list[str]:
    problems = _intent(answer, "SALESFORCE_PLATFORM_ACTION")
    text = str(answer.get("answer", ""))
    if answer.get("failure") != "PLATFORM_ACTION_UNAVAILABLE":
        problems.append(f"failure {answer.get('failure')}")
    if "not currently exposed" not in text or "Nothing was changed" not in text:
        problems.append("no accurate capability statement")
    if answer.get("pending_action"):
        problems.append("offered to run an unavailable action")
    if any(t.split(":")[0] in {"sf_create", "sf_dispatch"} for t in _tools(answer)):
        problems.append("attempted a change")
    return problems


Check = Callable[[dict[str, Any]], list[str]]
# Tests 8-10 change the connected org: they create, update and delete one clearly
# named test Account, each only after the confirm endpoint is called.
ACCEPTANCE: tuple[tuple[str, tuple[tuple[str, Check, bool], ...]], ...] = (
    ("TEST 1", (("What fields does Account have?", check_fields, True),)),
    ("TEST 2", (("Tell me about Account.", check_summary, True),)),
    ("TEST 3", (("Show me the first 10 Accounts.", check_first_ten, True),)),
    ("TEST 4", (("How many Accounts are there?", check_count, True),)),
    ("TEST 5", (("Find Acme.", check_search, True),)),
    ("TEST 6", (("Show Contacts related to Acme.", check_related, True),)),
    ("TEST 7", (("What are our open Opportunities?", check_open_opportunities, True),)),
    (
        "TEST 8",
        (
            (f"Create a test Account named {DEMO_RECORD}.", check_create_preview, True),
            (CONFIRM, check_created, True),
        ),
    ),
    (
        "TEST 9",
        (
            (f"Update {DEMO_RECORD} phone to 9999999999.", check_update_preview, True),
            (CONFIRM, check_updated, True),
        ),
    ),
    (
        "TEST 10",
        (
            (f"Delete {DEMO_RECORD}.", check_delete_preview, True),
            (CONFIRM, check_deleted, True),
        ),
    ),
    ("TEST 11", (("Create a custom object Project__c.", check_platform_unavailable, True),)),
    ("TEST 12", (("What is Kubernetes?", check_general, False),)),
    (
        "TEST 13",
        (
            ("Find Acme.", check_search, True),
            ("Show its Contacts.", check_follow_up_contacts, True),
            ("How many are there?", check_follow_up_count, True),
        ),
    ),
)


async def _ready(http: httpx.AsyncClient) -> dict[str, Any]:
    """Wait (bounded) for the backend to report Salesforce and MCP connected."""
    status: dict[str, Any] = {}
    for _ in range(30):
        response = await http.get("/api/v1/agent/status")
        if response.status_code == 401:
            raise SystemExit(
                "Backend authentication failed. Restart the backend so it uses the same "
                "agent-backend/.env token, or set AGENT_DEV_BEARER_TOKEN explicitly."
            )
        response.raise_for_status()
        status = response.json()
        if status.get("salesforce_state") == "disconnected":
            raise SystemExit(
                "REAL mode needs one authorized Salesforce connection. "
                "Open the demo UI and select Connect Salesforce."
            )
        if status.get("mcp_state") == "connected" and status.get("ollama_state") == "connected":
            return status
        await asyncio.sleep(1)
    raise SystemExit(
        "Salesforce MCP or Ollama did not become ready: "
        + json.dumps({k: status.get(k) for k in ("salesforce_state", "mcp_state", "ollama_state")})
    )


async def real_mode(base: str, token: str, only: set[str] | None = None) -> None:
    if base not in {"http://127.0.0.1:8000", "http://localhost:8000"}:
        raise SystemExit("Only the configured loopback backend is supported.")
    if not token:
        raise SystemExit("Set AGENT_DEV_BEARER_TOKEN locally; no token is printed.")
    results: list[dict[str, Any]] = []
    try:
        async with httpx.AsyncClient(
            base_url=base,
            headers={"Authorization": "Bearer " + token},
            timeout=300,
            follow_redirects=False,
            trust_env=False,
        ) as http:
            status = await _ready(http)
            print(
                json.dumps(
                    {
                        "mode": "REAL",
                        "model": status["model"]["model"],
                        "mcp_server": status["mcp_server"],
                        "mcp_state": status["mcp_state"],
                        "discovered_count": status["discovered_count"],
                        "allowed_count": status["allowed_count"],
                        "blocked_count": status["blocked_count"],
                        "exposed_tools": status["exposed_tools"],
                    }
                )
            )
            for name, turns in ACCEPTANCE:
                if only and name not in only:
                    continue
                conversation_id = None
                pending: str | None = None
                for step, (question, check, salesforce) in enumerate(turns, 1):
                    started = time.monotonic()
                    if question == CONFIRM:
                        if pending is None:
                            raise SystemExit(f"{name}: nothing to confirm; the preview failed.")
                        # The UI's Confirm button: executes exactly the previewed change.
                        response = await http.post(f"/api/v1/agent/actions/{pending}/confirm")
                    else:
                        payload: dict[str, Any] = {"message": question}
                        if conversation_id:
                            payload["conversation_id"] = conversation_id
                        response = await http.post("/api/v1/agent/chat", json=payload)
                    elapsed = time.monotonic() - started
                    response.raise_for_status()
                    answer = response.json()
                    conversation_id = answer.get("conversation_id") or conversation_id
                    pending = (answer.get("pending_action") or {}).get("action_id")
                    problems = check(answer)
                    target = SALESFORCE_TARGET_SECONDS if salesforce else GENERAL_TARGET_SECONDS
                    timing = answer.get("timing", {})
                    row = {
                        "test": name if len(turns) == 1 else f"{name}.{step}",
                        "question": question,
                        "result": "PASS" if not problems else "FAIL",
                        "problems": problems,
                        "latency_seconds": round(elapsed, 2),
                        "latency_target_met": elapsed <= target,
                        "intent": answer.get("intent"),
                        "workflow": answer.get("workflow"),
                        "status": answer.get("status"),
                        "failure": answer.get("failure"),
                        "pending_action": answer.get("pending_action"),
                        "tools": [
                            f"{t.get('tool')}:{t.get('status')}"
                            for t in answer.get("tool_history", [])
                        ],
                        "queries": [q for q in _queries(answer) if q],
                        "evidence_count": len(answer.get("evidence", [])),
                        "timing_ms": {
                            key: round(float(timing.get(key, 0)))
                            for key in ("router_ms", "mcp_ms", "model_ms", "backend_ms")
                        },
                        "answer": str(answer.get("answer", ""))[:600],
                    }
                    results.append(row)
                    print(json.dumps(row, ensure_ascii=False))
    except (httpx.ConnectError, httpx.ConnectTimeout) as error:
        raise SystemExit(
            f"Cannot reach the agent backend at {base}. Start it on port 8000, then retry."
        ) from error
    except httpx.TimeoutException as error:
        raise SystemExit(
            "The agent backend timed out. Check Ollama and Salesforce MCP, then retry."
        ) from error
    except httpx.HTTPStatusError as error:
        raise SystemExit(
            f"The agent backend returned HTTP {error.response.status_code}. "
            "Check its terminal for the matching request ID."
        ) from error
    passed = sum(1 for row in results if row["result"] == "PASS")
    print(
        json.dumps(
            {
                "summary": f"{passed}/{len(results)} PASS",
                "latency_targets_met": sum(1 for row in results if row["latency_target_met"]),
            }
        )
    )
    if passed != len(results):
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", required=True, choices=("real", "test"))
    parser.add_argument("--backend", default="http://127.0.0.1:8000")
    parser.add_argument("--only", nargs="*", help='e.g. --only "TEST 1" "TEST 8"')
    args = parser.parse_args()
    # Answers contain non-ASCII text (arrows, names); Windows consoles default to cp1252.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    if args.mode == "test":
        asyncio.run(test_mode())
    else:
        # Reads the process first, then the ignored backend .env. Never prints the token.
        asyncio.run(real_mode(args.backend, development_token(), set(args.only or ()) or None))


if __name__ == "__main__":
    main()
