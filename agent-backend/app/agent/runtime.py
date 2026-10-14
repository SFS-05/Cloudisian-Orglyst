import asyncio
import json
import logging
import re
from time import perf_counter
from typing import Literal
from uuid import UUID

from pydantic import JsonValue, ValidationError

from app.agent.answers import AgentAnswer, AgentTiming, AnswerClaim, DraftAnswer, ToolTrace
from app.agent.conversation import Conversation, ConversationStore
from app.agent.evidence_manager import EvidenceManager
from app.agent.guardrails import ExecutionBudget
from app.agent.planner import AGENT_POLICY, Planner
from app.agent.tool_executor import ToolExecutor
from app.common.errors import (
    ContextLimitError,
    LLMUnavailableError,
    ResourceLimitError,
    ToolValidationError,
)
from app.common.logging import AuditEvent
from app.config.settings import Settings
from app.intelligence.evidence import Evidence, Grounding
from app.llm.base import LLMProvider
from app.llm.models import ChatMessage, ModelStatus, ToolSpec
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.mcp_adapter import compact as project
from app.security.authorization import require_permission
from app.security.secrets import redact_text
from app.security.tenant import TenantContext
from app.tools.base import ToolStatus
from app.tools.schema import json_schema_for

GENERAL_CHAT_POLICY = """You are Orglyst, a Salesforce assistant by Cloudisian. /no_think
Answer the user's question directly in two or three short sentences of plain text.
You can answer greetings, general knowledge, software, and general Salesforce questions.
Do not claim that you inspected the connected Salesforce org in this response.
Never invent org-specific data, reveal credentials or internal reasoning, or claim to perform
an action.
If the user asks for org-specific facts, say that Salesforce read tools are required.
Do not output JSON, XML, thinking tags, or hidden reasoning.
"""


def needs_salesforce_evidence(question: str) -> bool:
    """Route connected-org questions to tools and everything else to local chat."""
    lower = " ".join(question.lower().split())
    if any(
        phrase in lower
        for phrase in (
            "can you help",
            "can u help",
            "what can you do",
            "how can you help",
            "hello",
            "good morning",
            "good afternoon",
            "good evening",
        )
    ) or lower in {"hi", "hey", "help"}:
        return False
    if lower.startswith(
        (
            "what is salesforce",
            "explain salesforce",
            "how does salesforce",
            "how to ",
            "how do i ",
        )
    ):
        return False
    return any(
        marker in lower
        for marker in (
            "salesforce",
            "account",
            "contact",
            "opportunit",
            "record",
            "object",
            "field",
            "flow",
            "apex",
            "permission",
            "component",
            "org",
            "fields does",
            "field on",
            "field usage",
            "depends on",
            "used by",
            "affected if",
            "impact of",
            "account object",
            "contact object",
            "opportunity object",
            "lead object",
            "case object",
            "object schema",
            "this component",
            "this flow",
            "this record",
            "top 10 account",
            "top account",
            "recent record",
            "recent account",
            "related record",
            "relationship",
            "who am i",
            "my profile",
            "org info",
            "why can this user",
            "access this field",
            "search my org",
            "find in salesforce",
        )
    )


CODE_REQUEST = re.compile(
    r"\b(code|function|script|snippet|class|regex|query|example)\b", re.IGNORECASE
)


def complete_sentences(text: str) -> str:
    """Drop a trailing fragment left when generation stops at the token cap."""
    stripped = text.rstrip()
    if not stripped or stripped.endswith((".", "!", "?", "`", ")", '"', "'", ":")):
        return stripped
    cut = max(stripped.rfind(marker) for marker in (". ", "! ", "? ", ".\n"))
    # Keep the fragment rather than lose most of a short answer.
    return stripped[: cut + 1] if cut >= len(stripped) // 3 else stripped


def plain_model_answer(text: str) -> str:
    """Accept plain prose and unwrap the test/provider JSON answer shape."""
    candidate = redact_text(text).strip()
    if candidate.startswith("{"):
        try:
            decoded = json.loads(candidate)
        except json.JSONDecodeError:
            pass
        else:
            if isinstance(decoded, dict) and isinstance(decoded.get("answer"), str):
                candidate = redact_text(decoded["answer"]).strip()
    if not candidate or "<think" in candidate.lower() or "</think" in candidate.lower():
        raise LLMUnavailableError()
    return candidate


def repair_bounded_read_arguments(
    tool: str, arguments: dict[str, JsonValue]
) -> dict[str, JsonValue] | None:
    """Repair only a missing WHERE in an otherwise bounded single SELECT."""
    if tool != "sf_query" or set(arguments) != {"q"}:
        return None
    query = arguments.get("q")
    if not isinstance(query, str):
        return None
    clean = query.strip()
    if (
        re.search(r"\bWHERE\b", clean, re.IGNORECASE)
        or len(re.findall(r"\bSELECT\b", clean, re.IGNORECASE)) != 1
        or not re.match(r"^SELECT\s", clean, re.IGNORECASE)
        or not re.search(r"\bFROM\s+[A-Za-z][A-Za-z0-9_]*\b", clean, re.IGNORECASE)
        or not re.search(r"\bLIMIT\s+(?:[1-9]|1\d|2[0-5])\s*$", clean, re.IGNORECASE)
        or any(marker in clean for marker in (";", "--", "/*", "*/"))
    ):
        return None
    limit_match = re.search(r"\bLIMIT\s+(?:[1-9]|1\d|2[0-5])\s*$", clean, re.IGNORECASE)
    if limit_match is None:
        return None
    before_limit = clean[: limit_match.start()].rstrip()
    ordering = re.search(r"\b(?:ORDER\s+BY|GROUP\s+BY|HAVING)\b", before_limit, re.IGNORECASE)
    insert_at = ordering.start() if ordering else len(before_limit)
    repaired = " ".join(
        part
        for part in (
            before_limit[:insert_at].strip(),
            "WHERE Id != null",
            before_limit[insert_at:].strip(),
            clean[limit_match.start() :].strip(),
        )
        if part
    )
    return {"q": repaired}


async def generate_general_answer(
    provider: LLMProvider,
    settings: Settings,
    inference_slots: asyncio.Semaphore,
    question: str,
    request_id: UUID,
    trace_id: UUID,
    *,
    conversation_id: UUID | None = None,
    prior_questions: tuple[str, ...] = (),
) -> AgentAnswer:
    """Use the local model without claiming or querying connected-org facts."""
    started = perf_counter()
    model = ModelStatus()
    model_ms = 0.0
    try:
        async with asyncio.timeout(settings.agent_timeout_seconds), inference_slots:
            model = await provider.diagnostics()
            if not model.available:
                raise LLMUnavailableError()
            general_messages = (
                ChatMessage(role="system", content=GENERAL_CHAT_POLICY),
                *(
                    ChatMessage(role="user", content="Earlier topic: " + prior)
                    for prior in prior_questions[-2:]
                ),
                ChatMessage(role="user", content=redact_text(question)),
            )
            payload = {
                "messages": [item.model_dump(mode="json") for item in general_messages],
                "tools": [],
            }
            if len(json.dumps(payload).encode()) > settings.max_context_bytes:
                raise ContextLimitError()
            model_started = perf_counter()
            try:
                budget = settings.llm_general_max_tokens * (
                    2 if CODE_REQUEST.search(question) else 1
                )
                response = await provider.chat(general_messages, max_tokens=budget)
            finally:
                model_ms = (perf_counter() - model_started) * 1000
            answer = complete_sentences(plain_model_answer(response.text))
        return AgentAnswer(
            status="complete",
            answer=answer,
            limitations=(
                "This response was generated by the local model; Salesforce was not queried.",
            ),
            conversation_id=conversation_id,
            model=model,
            llm_used=True,
            timing=AgentTiming(
                backend_ms=(perf_counter() - started) * 1000,
                model_ms=model_ms,
            ),
            request_id=request_id,
            trace_id=trace_id,
        )
    except (TimeoutError, LLMUnavailableError, ContextLimitError) as error:
        limitation = (
            "The local model reached its request time budget."
            if isinstance(error, TimeoutError)
            else "The local model could not produce a safe response."
        )
        return AgentAnswer(
            status="unavailable",
            answer="The local AI model is temporarily unavailable.",
            limitations=(limitation,),
            conversation_id=conversation_id,
            model=model,
            llm_used=model_ms > 0,
            timing=AgentTiming(
                backend_ms=(perf_counter() - started) * 1000,
                model_ms=model_ms,
            ),
            request_id=request_id,
            trace_id=trace_id,
        )


def safe_evidence(item: Evidence, data: dict[str, JsonValue]) -> Evidence:
    # Enrich the source evidence with a bounded projection of that same tool's actual result.
    # No model output enters this representation.
    return Evidence.model_validate(
        {
            **item.model_dump(mode="json"),
            "content": "",
            "claim": redact_text(item.claim) if item.claim else None,
            "source_identifier": redact_text(item.source_identifier),
            "provenance": redact_text(item.provenance),
            "structured_data": project(item.structured_data)
            if item.structured_data
            else {"result": project(data)},
            "limitations": [redact_text(text) for text in item.limitations]
            + ["Agent display and model context use a bounded, redacted projection."],
        }
    )


class AgentRuntime:
    def __init__(
        self,
        provider: LLMProvider,
        executor: ToolExecutor,
        settings: Settings,
        conversations: ConversationStore,
        inference_slots: asyncio.Semaphore | None = None,
    ) -> None:
        self.provider, self.executor, self.settings = provider, executor, settings
        self.planner = Planner(provider)
        self.conversations = conversations
        self.inference_slots = inference_slots or asyncio.Semaphore(
            settings.max_concurrent_llm_requests
        )

    def tools(self, context: TenantContext, question: str = "") -> tuple[ToolSpec, ...]:
        # A 1.7B CPU model performs much better with only relevant capabilities.
        lower = question.lower()
        if "flow" in lower:
            selected = {"sf_flow"}
        elif any(
            word in lower
            for word in (
                "field usage",
                "depends on",
                "affected",
                "impact",
                "permission",
                "why can",
            )
        ):
            selected = {"sf_discover", "sf_describe", "sf_readonly"}
        elif any(word in lower for word in ("related", "contacts belong", "relationship")):
            selected = {"sf_schema", "sf_relationships", "sf_search"}
        elif any(
            word in lower
            for word in ("fields does", "about the account object", "field on", "schema")
        ):
            selected = {"sf_schema"}
        elif any(word in lower for word in ("who am i", "user info", "my profile", "org info")):
            selected = {"sf_user_info"}
        elif "recent" in lower:
            selected = {"sf_recent", "sf_schema"}
        elif "find" in lower or "search" in lower:
            selected = {"sf_schema", "sf_search", "sf_query"}
        else:
            selected = {"sf_schema", "sf_query"}

        return tuple(
            ToolSpec(
                name=tool.definition.name,
                description=tool.definition.description,
                parameters=tool.definition.input_json_schema or json_schema_for(tool.input_schema),
            )
            for tool in self.executor.registry.list()
            if tool.definition.name in selected
            and tool.definition.required_permissions.issubset(context.permissions)
        )

    def check_context(self, messages: list[ChatMessage], tools: tuple[ToolSpec, ...]) -> None:
        payload = {
            "messages": [item.model_dump(mode="json") for item in messages],
            "tools": [item.model_dump(mode="json") for item in tools],
        }
        if len(json.dumps(payload).encode()) > self.settings.max_context_bytes:
            raise ContextLimitError()

    async def run(
        self,
        context: TenantContext,
        connection: ConnectionRecord,
        question: str,
        conversation_id: UUID | None,
        request_id: UUID,
        trace_id: UUID,
        *,
        acquired: tuple[UUID, Conversation] | None = None,
    ) -> AgentAnswer:
        """The bounded model tool loop.

        `acquired` is passed by the assistant, which has already routed the
        question and holds the conversation; this loop then releases it.
        """
        started = perf_counter()
        model_ms = 0.0
        tool_ms = 0.0
        mcp_ms = 0.0
        require_permission(context, "agent:chat")
        context.require_tenant(connection.tenant_id)
        if connection.user_id != context.user_id:
            from app.common.errors import AuthorizationError

            raise AuthorizationError()
        if acquired is None and (
            "top" in question.lower()
            and "account" in question.lower()
            and not any(
                term in question.lower() for term in (" by ", "rank", "amount", "revenue", "latest")
            )
        ):
            return AgentAnswer(
                status="clarification",
                answer=(
                    "What should define the top Accounts: revenue, activity, "
                    "creation date, or another field?"
                ),
                limitations=("A ranking field is needed before a bounded Salesforce query.",),
                timing=AgentTiming(backend_ms=(perf_counter() - started) * 1000),
                request_id=request_id,
                trace_id=trace_id,
            )
        identifier, conversation = acquired or self.conversations.acquire(
            context,
            connection.connection_id,
            conversation_id,
        )
        if acquired is None and not needs_salesforce_evidence(question):
            try:
                return await generate_general_answer(
                    self.provider,
                    self.settings,
                    self.inference_slots,
                    question,
                    request_id,
                    trace_id,
                    conversation_id=identifier,
                    prior_questions=tuple(conversation.questions),
                )
            finally:
                conversation.questions = [*conversation.questions[-1:], redact_text(question)]
                conversation.busy = False
        evidence: dict[UUID, Evidence] = {}
        traces: list[ToolTrace] = []
        limitations: list[str] = []
        model = ModelStatus()
        used = False
        draft: DraftAnswer | None = None
        clarified = False
        # The model replied in prose instead of the evidence-cited answer format.
        unstructured = False
        budget = ExecutionBudget(self.settings.max_agent_iterations, self.settings.max_tool_calls)
        tools = self.tools(context, question)
        active_tools = tools
        messages = [ChatMessage(role="system", content=AGENT_POLICY)]
        for prior in conversation.questions[-2:]:
            messages.append(ChatMessage(role="user", content="Earlier target context: " + prior))
        messages.append(ChatMessage(role="user", content=redact_text(question)))
        seen: set[str] = set()
        try:
            async with asyncio.timeout(self.settings.agent_timeout_seconds), self.inference_slots:
                model = await self.provider.diagnostics()
                if not model.available or model.model is None:
                    limitations.append(
                        "The configured model is missing or the inference server is unavailable."
                    )
                elif model.tool_calling not in {"advertised", "passed"}:
                    limitations.append("The selected model does not advertise tool calling.")
                elif not tools:
                    limitations.append(
                        "No authorized read-only tool can verify this question. "
                        "Field usage, impact, Flow and permission analysis need "
                        "additional capabilities."
                    )
                else:
                    while True:
                        budget.next_iteration()
                        self.check_context(messages, active_tools)
                        retry_tools: set[str] = set()
                        used = True
                        model_started = perf_counter()
                        try:
                            response = await self.planner.next(
                                tuple(messages),
                                active_tools,
                                model.model,
                                final=not active_tools,
                            )
                        finally:
                            model_ms += (perf_counter() - model_started) * 1000
                        if not response.tool_calls:
                            try:
                                draft = DraftAnswer.model_validate_json(response.text)
                            except ValidationError:
                                unstructured = True
                                limitations.append(
                                    "Model answer failed the structured answer contract."
                                )
                                break
                            if (
                                "<think" in draft.answer.lower()
                                or "</think" in draft.answer.lower()
                            ):
                                draft = None
                                limitations.append(
                                    "Model answer contained internal reasoning and was withheld."
                                )
                                break
                            if draft.clarification and not evidence:
                                clarified = True
                            elif not draft.evidence_ids or not set(draft.evidence_ids).issubset(
                                evidence
                            ):
                                draft = None
                                limitations.append(
                                    "Model answer cited missing or unknown evidence and was "
                                    "withheld."
                                )
                            break
                        messages.append(
                            ChatMessage(role="assistant", tool_calls=response.tool_calls)
                        )
                        for call in response.tool_calls:
                            key = call.name + json.dumps(call.arguments, sort_keys=True)
                            if key in seen:
                                limitations.append("A duplicate tool call was blocked.")
                                raise ResourceLimitError()
                            seen.add(key)
                            # The executor is the only path to a
                            # capability; context is server-owned.
                            try:
                                result = await self.executor.execute(
                                    context,
                                    call.name,
                                    call.arguments,
                                    budget,
                                    connection_id=connection.connection_id,
                                    request_id=request_id,
                                )
                            except ToolValidationError:
                                repaired = repair_bounded_read_arguments(call.name, call.arguments)
                                if repaired is not None:
                                    try:
                                        result = await self.executor.execute(
                                            context,
                                            call.name,
                                            repaired,
                                            budget,
                                            connection_id=connection.connection_id,
                                            request_id=request_id,
                                        )
                                    except ToolValidationError:
                                        repaired = None
                                    else:
                                        limitations.append(
                                            "A bounded read query was normalized to include "
                                            "a non-mutating WHERE predicate."
                                        )
                                if repaired is None:
                                    limitations.append(
                                        "An unknown tool or invalid tool arguments were rejected."
                                    )
                                    traces.append(ToolTrace(tool=call.name, status="rejected"))
                                    retry_tools.add(call.name)
                                    correction = (
                                        "Use exactly one 'q' argument containing one SELECT, "
                                        "a WHERE clause, and a final LIMIT from 1 to 25."
                                        if call.name == "sf_query"
                                        else "Use only the arguments in the registered tool schema."
                                    )
                                    messages.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_name=call.name,
                                            tool_call_id=call.call_id,
                                            content=json.dumps(
                                                {"status": "rejected", "reason": correction}
                                            ),
                                        )
                                    )
                                    continue
                            EvidenceManager().validate(
                                context,
                                result.evidence,
                                connection.org_id,
                                connection.connection_id,
                            )
                            if (
                                len(evidence) + len(result.evidence)
                                > self.settings.max_evidence_items
                            ):
                                raise ResourceLimitError()
                            for item in result.evidence:
                                evidence[item.evidence_id] = safe_evidence(item, result.data)
                            status = result.status.value
                            safe_args = {
                                key: redact_text(str(value))[:128]
                                for key, value in call.arguments.items()
                                if key
                                in {
                                    "objects",
                                    "sobject_name",
                                    "relationship_path",
                                    "flow_name",
                                }
                                and isinstance(value, (str, int, bool))
                            }
                            definition = self.executor.registry.get(call.name).definition
                            tool_ms += result.metadata.duration_ms
                            if definition.mcp_server:
                                mcp_ms += result.metadata.duration_ms
                            logging.getLogger("agent.audit").info(
                                "tool",
                                extra={
                                    "audit_event": AuditEvent(
                                        request_id=request_id,
                                        trace_id=trace_id,
                                        tenant_id=context.tenant_id,
                                        user_id=context.user_id,
                                        operation="agent_tool",
                                        tool=call.name,
                                        mcp_tool=definition.mcp_tool_name,
                                        duration_ms=result.metadata.duration_ms,
                                        status=200 if result.succeeded else 502,
                                        error_type=result.metadata.error_category,
                                    )
                                },
                            )
                            traces.append(
                                ToolTrace(
                                    tool=call.name,
                                    arguments=safe_args,
                                    status=status,
                                    mcp_server=definition.mcp_server,
                                    mcp_tool=definition.mcp_tool_name,
                                    duration_ms=result.metadata.duration_ms,
                                    evidence_ids=tuple(
                                        item.evidence_id for item in result.evidence
                                    ),
                                )
                            )
                            if result.status != ToolStatus.SUCCESS:
                                limitations.append(
                                    f"{call.name}: {status}; coverage {result.coverage.value}."
                                )
                            limitations.extend(redact_text(value) for value in result.warnings)
                            projected = [
                                {
                                    "evidence_id": str(item.evidence_id),
                                    "claim": evidence[item.evidence_id].claim,
                                    "data": evidence[item.evidence_id].structured_data,
                                    "limitations": evidence[item.evidence_id].limitations,
                                }
                                for item in result.evidence
                            ]
                            messages.append(
                                ChatMessage(
                                    role="tool",
                                    tool_name=call.name,
                                    tool_call_id=call.call_id,
                                    content=json.dumps(
                                        {
                                            "status": status,
                                            "coverage": result.coverage.value,
                                            "evidence": projected,
                                            "warnings": [redact_text(w) for w in result.warnings],
                                        }
                                    ),
                                )
                            )
                        # Give a small model one constrained correction attempt
                        # after schema/grammar validation rejects its arguments.
                        if retry_tools:
                            active_tools = tuple(t for t in tools if t.name in retry_tools)
                            continue
                        # Narrow the next step. After a terminal read, force a
                        # structured final answer instead of inviting repeats.
                        if (
                            any(t.tool == "sf_schema" for t in traces)
                            and any(t.name == "sf_query" for t in tools)
                            and not any(t.tool == "sf_query" for t in traces)
                        ):
                            active_tools = tuple(t for t in tools if t.name == "sf_query")
                        elif (
                            any(t.tool == "sf_discover" for t in traces)
                            and any(t.name == "sf_describe" for t in tools)
                            and not any(t.tool == "sf_describe" for t in traces)
                        ):
                            active_tools = tuple(t for t in tools if t.name == "sf_describe")
                        elif any(t.tool == "sf_describe" for t in traces) and any(
                            t.name == "sf_readonly" for t in tools
                        ):
                            active_tools = tuple(t for t in tools if t.name == "sf_readonly")
                        else:
                            active_tools = ()
        except (ResourceLimitError, ContextLimitError):
            limitations.append("The agent reached its iteration, tool, evidence or context budget.")
        except TimeoutError:
            limitations.append("The agent reached its request time budget.")
        except LLMUnavailableError as error:
            limitations.append(error.public_message)
        finally:
            conversation.questions = [*conversation.questions[-1:], redact_text(question)]
            conversation.busy = False

        if unstructured and not traces and not evidence:
            # The model answered without reading Salesforce at all: the question did not
            # need the org. Answer it from general knowledge instead of failing; that path
            # never presents org facts and says Salesforce was not queried.
            general = await generate_general_answer(
                self.provider,
                self.settings,
                self.inference_slots,
                question,
                request_id,
                trace_id,
                conversation_id=identifier,
                prior_questions=tuple(conversation.questions[:-1]),
            )
            return general.model_copy(
                update={
                    "timing": general.timing.model_copy(
                        update={
                            "backend_ms": (perf_counter() - started) * 1000,
                            "model_ms": general.timing.model_ms + model_ms,
                        }
                    )
                }
            )

        claims = tuple(
            AnswerClaim(
                text=item.claim or "",
                evidence_ids=(item.evidence_id,),
                grounding="confirmed",
            )
            for item in evidence.values()
            if item.claim and item.grounding == Grounding.CONFIRMED
        )
        inferred: tuple[AnswerClaim, ...] = ()
        if draft and draft.evidence_ids:
            inferred = (
                AnswerClaim(
                    text=redact_text(draft.answer),
                    evidence_ids=draft.evidence_ids,
                    grounding="inferred",
                ),
            )
        limitations.extend(text for item in evidence.values() for text in item.limitations)
        if inferred:
            limitations.append(
                "Model interpretation is inferred; citation validation "
                "does not prove its semantics."
            )
        final_status: Literal["complete", "partial", "clarification", "unavailable"]
        if clarified and any(trace.status not in {"success", "partial"} for trace in traces):
            # A Salesforce read failed: say so (the reason is in the limitations), rather
            # than asking the user to rephrase a question that was fine.
            answer = (
                "I couldn't complete the Salesforce lookup for this question; "
                "the reason is below. Try again, or ask it a little differently."
            )
            final_status = "unavailable"
        elif clarified:
            # Unvalidated no-evidence model prose is not published as Salesforce fact.
            answer = (
                "Could you be a bit more specific? Name the object, field, record or "
                "component (for example a flow or permission set) you mean."
            )
            final_status = "clarification"
        elif inferred:
            answer = inferred[0].text
            final_status = (
                "partial" if any(trace.status != "success" for trace in traces) else "complete"
            )
        elif claims:
            flow_claims = (
                tuple(claim.text for claim in claims)
                if any(trace.tool == "sf_flow" for trace in traces)
                else ()
            )
            answer = (
                " ".join(flow_claims)
                if flow_claims
                else (
                    "Retrieved evidence is available below; a validated "
                    "model interpretation was not produced."
                )
            )
            final_status = "partial"
        else:
            answer = "No verified Salesforce answer could be produced."
            final_status = "unavailable"
        return AgentAnswer(
            status=final_status,
            answer=answer,
            confirmed=claims,
            inferred=inferred,
            evidence=tuple(evidence.values()),
            tool_history=tuple(traces),
            limitations=tuple(dict.fromkeys(limitations)),
            conversation_id=identifier,
            model=model,
            salesforce_queried=any(
                t.status in {"success", "partial", "failed", "timeout"} for t in traces
            ),
            llm_used=used,
            timing=AgentTiming(
                backend_ms=(perf_counter() - started) * 1000,
                model_ms=model_ms,
                tool_ms=tool_ms,
                mcp_ms=mcp_ms,
            ),
            request_id=request_id,
            trace_id=trace_id,
        )
