"""One assistant over two paths.

    question -> SalesforceIntentRouter
        GENERAL          -> local model answer (no Salesforce call of any kind)
        deterministic    -> SalesforceWorkflows -> evidence -> grounded lead -> answer
        SALESFORCE_OTHER -> the bounded model tool loop (Flow, identity, ...)

The router and workflows are code; the model classifies only a genuinely
ambiguous entity and writes a lead sentence that is checked against evidence.
"""

import asyncio
import json
import logging
import re
from time import monotonic, perf_counter
from typing import Literal, cast
from uuid import UUID

from app.agent.actions import ActionIntent, PendingAction, PendingActionStore
from app.agent.answers import AgentAnswer, AgentTiming, AnswerClaim, PendingActionView
from app.agent.conversation import Conversation, ConversationStore
from app.agent.grounding import write_lead
from app.agent.guardrails import ExecutionBudget
from app.agent.intent import (
    AMBIGUITY_PROMPT,
    MUTATING_INTENTS,
    Intent,
    RoutedIntent,
    SalesforceIntentRouter,
)
from app.agent.metadata_actions import MetadataActions
from app.agent.platform_actions import PlatformActions
from app.agent.policy import AgentPermissionPolicy
from app.agent.record_actions import RecordActions
from app.agent.runtime import AgentRuntime, generate_general_answer
from app.agent.workflows import (
    NOT_VERIFIED,
    SCHEMA_TOOL,
    SalesforceWorkflows,
    SchemaCache,
    WorkflowOutcome,
)
from app.common.errors import ApplicationError, FailureKind, LLMUnavailableError
from app.common.logging import AuditEvent
from app.config.settings import Settings
from app.llm.base import LLMProvider
from app.llm.models import ChatMessage, ModelStatus
from app.salesforce.capabilities import SalesforceCapabilityProvider
from app.salesforce.connection_models import ConnectionRecord
from app.security.secrets import redact_text
from app.security.tenant import TenantContext

# What the user should do next, per failure. Safe, specific, no internals.
FAILURE_ADVICE: dict[str, str] = {
    FailureKind.AUTH_FAILURE: (
        "Salesforce authentication expired and could not be refreshed. Reconnect Salesforce."
    ),
    FailureKind.MCP_TRANSPORT_FAILURE: (
        "The Salesforce MCP session disconnected and could not be re-established. "
        "Retry in a moment."
    ),
    FailureKind.MCP_TIMEOUT: "Salesforce MCP did not respond in time. Retry in a moment.",
    FailureKind.MCP_INITIALIZATION_FAILURE: (
        "Salesforce MCP could not start a session. Check that the MCP server is enabled."
    ),
    FailureKind.TOOL_NOT_FOUND: (
        "The needed Salesforce read capability is not available right now. Retry in a moment."
    ),
    FailureKind.SALESFORCE_QUERY_FAILURE: "Salesforce rejected the generated read query.",
    FailureKind.TOOL_FAILURE: "Salesforce could not complete this request.",
}
_TRANSIENT = {FailureKind.MCP_TRANSPORT_FAILURE, FailureKind.MCP_TIMEOUT}
# Replies that decide a pending action, only when one is waiting.
_CONFIRM = re.compile(
    r"^\s*(yes|y|confirm(ed)?|go ahead|do it|proceed|ok(ay)?|sure|approved?"
    r"|yes,?\s+(please|do it|confirm|delete it|create it|update it))\s*[.!]*\s*$",
    re.IGNORECASE,
)
_CANCEL = re.compile(
    r"^\s*(no|n|cancel|stop|abort|don'?t|never ?mind|nope)\s*[.!]*\s*$", re.IGNORECASE
)

# Words that make an otherwise general-looking question worth checking against
# the org's custom objects ("Show Projects").
_DATA_CUE = re.compile(
    r"\b(show|list|find|how many|count|create|add|update|delete|records?|fields?)\b", re.I
)


class Assistant:
    def __init__(
        self,
        provider: LLMProvider,
        settings: Settings,
        conversations: ConversationStore,
        inference_slots: asyncio.Semaphore,
        schemas: SchemaCache,
        actions: PendingActionStore | None = None,
        permission: AgentPermissionPolicy | None = None,
    ) -> None:
        self.provider, self.settings = provider, settings
        self.conversations, self.inference_slots = conversations, inference_slots
        self.schemas = schemas
        self.actions = actions or PendingActionStore(settings.agent_confirmation_ttl_seconds)
        self.permission = permission or AgentPermissionPolicy.from_settings(settings)
        self.router = SalesforceIntentRouter()
        self._warming: set[UUID] = set()

    async def answer(
        self,
        *,
        context: TenantContext,
        question: str,
        conversation_id: UUID | None,
        record: ConnectionRecord | None,
        capabilities: SalesforceCapabilityProvider | None,
        request_id: UUID,
        trace_id: UUID,
    ) -> AgentAnswer:
        started = perf_counter()
        identifier, conversation = self.conversations.acquire(
            context, record.connection_id if record else None, conversation_id
        )
        released = False
        try:
            waiting = self.actions.pending_for(context, identifier)
            if waiting is not None and (_CONFIRM.match(question) or _CANCEL.match(question)):
                decision = "confirm" if _CONFIRM.match(question) else "cancel"
                answer = await self._resolve(
                    context,
                    waiting,
                    decision,
                    record,
                    capabilities,
                    conversation,
                    identifier,
                    request_id,
                    trace_id,
                    started,
                )
                self._audit(context, record, answer, request_id, trace_id)
                return answer
            router_started = perf_counter()
            known = self.schemas.vocabulary(record.connection_id) if record else None
            routed = self.router.route(question, conversation.focus, known)
            router_ms = (perf_counter() - router_started) * 1000
            if (
                known is None
                and record is not None
                and capabilities is not None
                and (routed.intent is not Intent.GENERAL or _DATA_CUE.search(question))
            ):
                # Custom objects ("Projects") are only known once the org's object
                # list is loaded; never loaded for a general question.
                known = await self.load_vocabulary(context, record, capabilities)
                if known:
                    routed = self.router.route(question, conversation.focus, known)
            model_ms = 0.0
            if routed.ambiguous_entity and record is not None:
                routed, model_ms = await self._disambiguate(routed, conversation)
            if routed.intent is Intent.GENERAL:
                answer = await generate_general_answer(
                    self.provider,
                    self.settings,
                    self.inference_slots,
                    question,
                    request_id,
                    trace_id,
                    conversation_id=identifier,
                    prior_questions=tuple(conversation.questions),
                )
                answer = answer.model_copy(
                    update={
                        "intent": Intent.GENERAL.value,
                        "workflow": "general",
                        "timing": answer.timing.model_copy(
                            update={
                                "router_ms": router_ms,
                                "model_ms": answer.timing.model_ms + model_ms,
                                "backend_ms": (perf_counter() - started) * 1000,
                            }
                        ),
                    }
                )
            elif record is None or capabilities is None:
                answer = AgentAnswer(
                    status="unavailable",
                    answer="Connect Salesforce to answer questions about your org.",
                    limitations=("No authorized Salesforce connection is available.",),
                    conversation_id=identifier,
                    intent=routed.intent.value,
                    workflow="unavailable",
                    failure=FailureKind.AUTH_FAILURE.value,
                    timing=AgentTiming(
                        backend_ms=(perf_counter() - started) * 1000, router_ms=router_ms
                    ),
                    request_id=request_id,
                    trace_id=trace_id,
                )
            elif routed.intent in MUTATING_INTENTS:
                answer = await self._change(
                    context,
                    record,
                    capabilities,
                    question,
                    routed,
                    identifier,
                    conversation,
                    request_id,
                    trace_id,
                    started,
                    router_ms,
                )
            elif routed.intent is Intent.SALESFORCE_OTHER:
                released = True  # the tool loop releases the conversation
                answer = await self._tool_loop(
                    context,
                    record,
                    capabilities,
                    question,
                    identifier,
                    conversation,
                    request_id,
                    trace_id,
                    started,
                    router_ms,
                )
                conversation.focus.last_intent = Intent.SALESFORCE_OTHER
            else:
                answer = await self._workflow(
                    context,
                    record,
                    capabilities,
                    question,
                    routed,
                    identifier,
                    conversation,
                    request_id,
                    trace_id,
                    started,
                    router_ms,
                    model_ms,
                )
        finally:
            if not released:
                conversation.questions = [*conversation.questions[-1:], redact_text(question)]
                conversation.busy = False
        self._audit(context, record, answer, request_id, trace_id)
        return answer

    # --- org vocabulary ----------------------------------------------------------

    def _custom_objects(self, record: ConnectionRecord) -> tuple[str, ...]:
        words = self.schemas.vocabulary(record.connection_id) or {}
        return tuple(sorted(set(words.values())))

    def warm_vocabulary(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        capabilities: SalesforceCapabilityProvider,
    ) -> None:
        """Load the org's custom objects in the background (status polls call this)."""
        if (
            self.schemas.vocabulary(record.connection_id) is not None
            or record.connection_id in self._warming
        ):
            return
        self._warming.add(record.connection_id)

        async def load() -> None:
            try:
                await self.load_vocabulary(context, record, capabilities)
            finally:
                self._warming.discard(record.connection_id)

        asyncio.get_running_loop().create_task(load())

    async def load_vocabulary(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        capabilities: SalesforceCapabilityProvider,
    ) -> dict[str, str] | None:
        """The org's custom objects by name and label, cached per connection."""
        cached = self.schemas.vocabulary(record.connection_id)
        if cached is not None:
            return cached
        try:
            prepared = await capabilities.prepare(context, record)
            if not prepared.executor.registry.has(SCHEMA_TOOL):
                return None
            result = await prepared.executor.execute(
                context,
                SCHEMA_TOOL,
                {},
                ExecutionBudget(1, 1),
                connection_id=record.connection_id,
            )
        except ApplicationError:
            return None
        parsed = result.data.get("parsed")
        objects = parsed.get("objects") if isinstance(parsed, dict) else None
        if not result.succeeded or not isinstance(objects, list):
            return None
        words: dict[str, str] = {}
        for item in objects:
            api = item.get("api_name") if isinstance(item, dict) else None
            if not isinstance(api, str) or not api.endswith("__c"):
                continue
            base = api.removesuffix("__c").lower()
            label = str(item.get("label") or "").lower()  # type: ignore[union-attr]
            for word in {base, base.replace("_", ""), label.replace(" ", "")}:
                if word:
                    words.setdefault(word, api)
        self.schemas.set_vocabulary(record.connection_id, words)
        return words

    # --- paths -----------------------------------------------------------------

    async def _disambiguate(
        self, routed: RoutedIntent, conversation: Conversation
    ) -> tuple[RoutedIntent, float]:
        """Ask the model one label: is this term a CRM record or general knowledge?"""
        entity = routed.ambiguous_entity or ""
        started = perf_counter()
        label: str | None = None
        try:
            async with asyncio.timeout(self.settings.llm_classify_timeout_seconds):
                async with self.inference_slots:
                    response = await self.provider.chat(
                        (
                            ChatMessage(role="system", content=AMBIGUITY_PROMPT),
                            ChatMessage(role="user", content="Term: " + redact_text(entity)[:80]),
                        ),
                        max_tokens=16,
                    )
            text = response.text.strip().lower()
            try:
                decoded = json.loads(text)
                label = str(decoded.get("label", "")) if isinstance(decoded, dict) else None
            except json.JSONDecodeError:
                label = "crm" if "crm" in text else "general" if "general" in text else None
        except (TimeoutError, LLMUnavailableError):
            label = None
        elapsed = (perf_counter() - started) * 1000
        if label is None:
            # Without a verdict, stay with the conversation's topic.
            label = (
                "crm" if conversation.focus.last_intent not in {None, Intent.GENERAL} else "general"
            )
        if label == "crm":
            return (
                RoutedIntent(
                    Intent.SALESFORCE_SEARCH, entity=entity, source="model", confidence=0.7
                ),
                elapsed,
            )
        return RoutedIntent(Intent.GENERAL, source="model", confidence=0.7), elapsed

    async def _tool_loop(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        capabilities: SalesforceCapabilityProvider,
        question: str,
        identifier: UUID,
        conversation: Conversation,
        request_id: UUID,
        trace_id: UUID,
        started: float,
        router_ms: float,
    ) -> AgentAnswer:
        try:
            prepared = await capabilities.prepare(context, record)
        except ApplicationError as error:
            conversation.questions = [*conversation.questions[-1:], redact_text(question)]
            conversation.busy = False
            return self._unavailable(
                error, identifier, Intent.SALESFORCE_OTHER, started, router_ms, request_id, trace_id
            )
        runtime = AgentRuntime(
            self.provider,
            prepared.executor,
            self.settings,
            self.conversations,
            self.inference_slots,
        )
        answer = await runtime.run(
            context,
            record,
            question,
            identifier,
            request_id,
            trace_id,
            acquired=(identifier, conversation),
        )
        return answer.model_copy(
            update={
                "intent": Intent.SALESFORCE_OTHER.value,
                "workflow": "model_tool_loop",
                "limitations": (*prepared.warnings, *answer.limitations),
                "timing": answer.timing.model_copy(
                    update={"router_ms": router_ms, "backend_ms": (perf_counter() - started) * 1000}
                ),
            }
        )

    async def _workflow(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        capabilities: SalesforceCapabilityProvider,
        question: str,
        routed: RoutedIntent,
        identifier: UUID,
        conversation: Conversation,
        request_id: UUID,
        trace_id: UUID,
        started: float,
        router_ms: float,
        model_ms: float,
    ) -> AgentAnswer:
        try:
            prepared = await capabilities.prepare(context, record)
        except ApplicationError as error:
            return self._unavailable(
                error, identifier, routed.intent, started, router_ms, request_id, trace_id
            )
        workflows = SalesforceWorkflows(prepared.executor, self.schemas)
        budget = ExecutionBudget(self.settings.max_agent_iterations, self.settings.max_tool_calls)
        try:
            async with asyncio.timeout(self.settings.agent_timeout_seconds):
                outcome = await workflows.run(
                    routed, context, record, request_id, budget, conversation.focus
                )
                lead, lead_ms, lead_limit, used = await write_lead(
                    self.provider, self.settings, self.inference_slots, question, outcome
                )
        except TimeoutError:
            return AgentAnswer(
                status="unavailable",
                answer=NOT_VERIFIED + " The request reached its time budget.",
                limitations=("The Salesforce read and summary exceeded the request time budget.",),
                conversation_id=identifier,
                intent=routed.intent.value,
                workflow=routed.intent.value.lower(),
                failure=FailureKind.MCP_TIMEOUT.value,
                timing=AgentTiming(
                    backend_ms=(perf_counter() - started) * 1000, router_ms=router_ms
                ),
                request_id=request_id,
                trace_id=trace_id,
            )
        if outcome.focus is not None:
            conversation.focus = outcome.focus
        return self._compose(
            outcome,
            lead,
            lead_ms + model_ms,
            lead_limit,
            used,
            prepared.warnings,
            identifier,
            started,
            router_ms,
            request_id,
            trace_id,
        )

    # --- changes ------------------------------------------------------------------

    async def _change(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        capabilities: SalesforceCapabilityProvider,
        question: str,
        routed: RoutedIntent,
        identifier: UUID,
        conversation: Conversation,
        request_id: UUID,
        trace_id: UUID,
        started: float,
        router_ms: float,
    ) -> AgentAnswer:
        """Plan a change, then ask for confirmation or (by policy) execute it."""
        try:
            prepared = await capabilities.prepare(context, record)
        except ApplicationError as error:
            return self._unavailable(
                error, identifier, routed.intent, started, router_ms, request_id, trace_id
            )
        if routed.intent is Intent.SALESFORCE_METADATA_CREATE:
            metadata = MetadataActions(
                prepared.executor,
                self.schemas,
                self.permission,
                self.schemas.vocabulary(record.connection_id),
            )
            result = await metadata.plan(routed, context, record, request_id, conversation.focus)
        elif routed.intent is Intent.SALESFORCE_PLATFORM_ACTION:
            platform = PlatformActions(
                prepared.executor, self.schemas, self.permission, prepared.platform_available
            )
            result = await platform.plan(routed, context, record, request_id, question)
        else:
            records = RecordActions(
                prepared.executor,
                self.schemas,
                self.permission,
                self._custom_objects(record),
            )
            result = await records.plan(routed, context, record, request_id, conversation.focus)
        if result.plan is None:
            return self._compose(
                result.outcome,
                result.outcome.lead,
                0.0,
                None,
                False,
                prepared.warnings,
                identifier,
                started,
                router_ms,
                request_id,
                trace_id,
            )
        action = self.actions.create(context, record.connection_id, identifier, result.plan)
        if result.plan.requires_confirmation:
            answer = self._compose(
                result.outcome,
                self._preview_text(action),
                0.0,
                None,
                False,
                prepared.warnings,
                identifier,
                started,
                router_ms,
                request_id,
                trace_id,
            )
            return answer.model_copy(
                update={
                    "status": "confirmation_required",
                    "pending_action": self._view(action),
                    "failure": None,
                }
            )
        # The policy auto-executes this risk level: confirmed by policy, not by a person.
        return await self._resolve(
            context,
            action,
            "confirm",
            record,
            capabilities,
            conversation,
            identifier,
            request_id,
            trace_id,
            started,
            by="policy",
        )

    async def resolve_action(
        self,
        *,
        context: TenantContext,
        action_id: UUID,
        decision: str,
        record: ConnectionRecord | None,
        capabilities: SalesforceCapabilityProvider | None,
        request_id: UUID,
        trace_id: UUID,
    ) -> AgentAnswer:
        """Confirm or cancel a pending action (the UI's buttons)."""
        started = perf_counter()
        action = self.actions.get(context, action_id)
        identifier, conversation = self.conversations.acquire(
            context, action.connection_id, action.conversation_id
        )
        try:
            answer = await self._resolve(
                context,
                action,
                decision,
                record,
                capabilities,
                conversation,
                identifier,
                request_id,
                trace_id,
                started,
            )
        finally:
            conversation.busy = False
        self._audit(context, record, answer, request_id, trace_id)
        return answer

    async def _resolve(
        self,
        context: TenantContext,
        action: PendingAction,
        decision: str,
        record: ConnectionRecord | None,
        capabilities: SalesforceCapabilityProvider | None,
        conversation: Conversation,
        identifier: UUID,
        request_id: UUID,
        trace_id: UUID,
        started: float,
        *,
        by: str = "user",
    ) -> AgentAnswer:
        plan = action.plan
        intent = plan.intent.value
        if decision == "cancel":
            self.actions.cancel(context, plan.action_id)
            return AgentAnswer(
                status="cancelled",
                answer=f"Cancelled: {plan.preview.action} ({plan.preview.target}). "
                "Nothing was changed in Salesforce.",
                conversation_id=identifier,
                intent=intent,
                workflow="action_cancelled",
                timing=AgentTiming(backend_ms=(perf_counter() - started) * 1000),
                request_id=request_id,
                trace_id=trace_id,
            )
        if action.result is not None:
            # Already executed: a repeated confirmation returns the same result.
            return action.result
        if record is None or capabilities is None or record.connection_id != action.connection_id:
            return AgentAnswer(
                status="unavailable",
                answer="The Salesforce connection for this action is no longer available. "
                "Nothing was changed.",
                conversation_id=identifier,
                intent=intent,
                failure=FailureKind.AUTH_FAILURE.value,
                request_id=request_id,
                trace_id=trace_id,
            )
        self.actions.confirm(context, plan.action_id, by)
        try:
            prepared = await capabilities.prepare(context, record)
        except ApplicationError as error:
            answer = self._unavailable(
                error, identifier, Intent.SALESFORCE_OTHER, started, 0.0, request_id, trace_id
            )
            self.actions.finish(action, answer, ok=False)
            return answer
        runner: RecordActions | PlatformActions | MetadataActions
        if plan.intent is ActionIntent.CREATE_METADATA:
            runner = MetadataActions(prepared.executor, self.schemas, self.permission)
        elif plan.server == "headless-360":
            runner = PlatformActions(
                prepared.executor, self.schemas, self.permission, prepared.platform_available
            )
        else:
            runner = RecordActions(
                prepared.executor, self.schemas, self.permission, self._custom_objects(record)
            )
        try:
            async with asyncio.timeout(self.settings.agent_timeout_seconds):
                outcome = await runner.execute(
                    plan, context, record, request_id, conversation.focus
                )
        except TimeoutError:
            answer = AgentAnswer(
                status="unavailable",
                answer="The change did not finish within the time budget, so its outcome is "
                "unknown. It was not retried. Check the record before trying again.",
                conversation_id=identifier,
                intent=intent,
                failure=FailureKind.MCP_TIMEOUT.value,
                request_id=request_id,
                trace_id=trace_id,
            )
            self.actions.finish(action, answer, ok=False)
            return answer
        if outcome.focus is not None:
            conversation.focus = outcome.focus
        conversation.questions = [*conversation.questions[-1:], f"{plan.preview.action}"]
        answer = self._compose(
            outcome,
            outcome.lead,
            0.0,
            None,
            False,
            prepared.warnings,
            identifier,
            started,
            0.0,
            request_id,
            trace_id,
        )
        self.actions.finish(action, answer, ok=outcome.status == "complete")
        return answer

    def _view(self, action: PendingAction) -> PendingActionView:
        preview = action.plan.preview
        remaining = max(0, int(self.actions.ttl_seconds - (monotonic() - action.created)))
        return PendingActionView(
            action_id=action.plan.action_id,
            action=preview.action,
            target=preview.target,
            changes=preview.changes,
            risk=preview.risk.value,
            impact=preview.impact,
            warnings=preview.warnings,
            confirm_label=preview.confirm_label,
            expires_in_seconds=remaining,
        )

    @staticmethod
    def _preview_text(action: PendingAction) -> str:
        preview = action.plan.preview
        lines = [
            "Please review this change before it is made:",
            "",
            f"- **Action:** {preview.action}",
            f"- **Target:** {preview.target}",
        ]
        if preview.changes:
            lines.append("- **Changes:** " + "; ".join(preview.changes))
        lines += [f"- **Risk:** {preview.risk.value}", "", preview.impact]
        lines += [f"\n⚠ {warning}" for warning in preview.warnings]
        lines += ["", f"Reply **confirm** to {preview.confirm_label.lower()}, or **cancel**."]
        return "\n".join(lines)

    # --- composition -------------------------------------------------------------

    def _compose(
        self,
        outcome: WorkflowOutcome,
        lead: str,
        model_ms: float,
        lead_limitation: str | None,
        model_used: bool,
        warnings: tuple[str, ...],
        identifier: UUID,
        started: float,
        router_ms: float,
        request_id: UUID,
        trace_id: UUID,
    ) -> AgentAnswer:
        text = lead
        if outcome.status == "unavailable" and outcome.failure:
            advice = FAILURE_ADVICE.get(outcome.failure)
            if advice and advice not in text:
                text = f"{text} {advice}"
        if outcome.body:
            text = f"{text}\n\n{outcome.body}"
        confirmed = tuple(
            AnswerClaim(text=claim, evidence_ids=ids, grounding="confirmed")
            for claim, ids in outcome.claims
            if ids and set(ids).issubset(outcome.evidence)
        )
        inferred: tuple[AnswerClaim, ...] = ()
        if model_used and lead != outcome.lead and confirmed:
            inferred = (
                AnswerClaim(
                    text=lead,
                    evidence_ids=tuple(dict.fromkeys(i for c in confirmed for i in c.evidence_ids)),
                    grounding="inferred",
                ),
            )
        limitations = [*warnings, *outcome.limitations]
        if lead_limitation:
            limitations.append(lead_limitation)
        status: Literal["complete", "partial", "clarification", "unavailable"] = outcome.status
        return AgentAnswer(
            status=status,
            answer=text,
            confirmed=confirmed,
            inferred=inferred,
            evidence=tuple(outcome.evidence.values()),
            tool_history=tuple(outcome.traces),
            limitations=tuple(dict.fromkeys(redact_text(item) for item in limitations)),
            conversation_id=identifier,
            model=ModelStatus(),
            salesforce_queried=bool(outcome.traces),
            llm_used=model_used,
            timing=AgentTiming(
                backend_ms=(perf_counter() - started) * 1000,
                router_ms=router_ms,
                model_ms=model_ms,
                tool_ms=outcome.tool_ms,
                mcp_ms=outcome.mcp_ms,
            ),
            intent=outcome.intent.value,
            workflow=outcome.workflow,
            failure=outcome.failure.value if outcome.failure else None,
            request_id=request_id,
            trace_id=trace_id,
        )

    @staticmethod
    def _unavailable(
        error: ApplicationError,
        identifier: UUID,
        intent: Intent,
        started: float,
        router_ms: float,
        request_id: UUID,
        trace_id: UUID,
    ) -> AgentAnswer:
        failure = error.failure or FailureKind.TOOL_FAILURE
        advice = FAILURE_ADVICE.get(failure, error.public_message)
        return AgentAnswer(
            status="unavailable",
            answer=f"{NOT_VERIFIED} {advice}",
            limitations=(
                error.public_message,
                "No fallback or synthetic Salesforce data was used.",
            ),
            conversation_id=identifier,
            intent=intent.value,
            workflow="unavailable",
            failure=failure.value,
            timing=AgentTiming(backend_ms=(perf_counter() - started) * 1000, router_ms=router_ms),
            request_id=request_id,
            trace_id=trace_id,
        )

    def _audit(
        self,
        context: TenantContext,
        record: ConnectionRecord | None,
        answer: AgentAnswer,
        request_id: UUID,
        trace_id: UUID,
    ) -> None:
        logging.getLogger("agent.audit").info(
            "agent",
            extra={
                "audit_event": AuditEvent(
                    request_id=request_id,
                    trace_id=trace_id,
                    tenant_id=context.tenant_id,
                    user_id=context.user_id,
                    operation="agent_answer",
                    duration_ms=answer.timing.backend_ms,
                    status=200,
                    error_type=answer.failure,
                    tool=",".join(dict.fromkeys(t.tool for t in answer.tool_history)) or None,
                    connection_id=record.connection_id if record else None,
                    intent=answer.intent,
                    workflow=answer.workflow,
                    router_ms=answer.timing.router_ms,
                    mcp_ms=answer.timing.mcp_ms,
                    model_ms=answer.timing.model_ms,
                    evidence_count=len(answer.evidence),
                    result_status=answer.status,
                )
            },
        )


def is_transient(answer: AgentAnswer) -> bool:
    return answer.failure in {kind.value for kind in _TRANSIENT}


__all__ = ["Assistant", "is_transient", "cast"]
