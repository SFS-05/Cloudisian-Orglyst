"""The model's only job on a Salesforce answer: one short lead over verified facts.

The facts, lists and counts are produced by the workflows from tool results.
The model may phrase a lead sentence; `grounded()` then enforces in code that
the sentence introduces no number, API name, quoted value or proper noun that
is absent from the verified evidence. A sentence that fails is discarded and
the deterministic lead is used instead. The model cannot add a Salesforce fact.
"""

import asyncio
import json
import re
from time import perf_counter

from app.agent.workflows import WorkflowOutcome
from app.common.errors import LLMUnavailableError
from app.config.settings import Settings
from app.llm.base import LLMProvider
from app.llm.models import ChatMessage
from app.security.secrets import redact_text

EVIDENCE_POLICY = """/no_think
Answer the question in one or two short sentences using ONLY the facts given.
Use only names and numbers that appear in the facts. Plain text, no lists."""

# Words that may start or appear capitalized without being Salesforce facts.
_ALLOWED = {
    "i",
    "salesforce",
    "crm",
    "id",
    "ids",
    "api",
    "org",
    "sobject",
    "the",
    "this",
    "these",
    "your",
    "you",
    "it",
    "its",
    "there",
    "here",
    "a",
    "an",
    "and",
    "or",
    "of",
    "in",
    "for",
    "with",
    "yes",
    "no",
    "note",
    "overall",
    "currently",
    "each",
    "every",
    "all",
    "some",
    "they",
    "their",
    "we",
    "our",
    "my",
    "which",
    "that",
    "those",
    "both",
}
_NUMBER = re.compile(r"(?<![\w.])\d[\d,]*(?:\.\d+)?(?![\w])")
_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _words(text: str) -> set[str]:
    return {word.lower() for word in _WORD.findall(text)}


def _numbers(text: str) -> set[str]:
    return {value.replace(",", "") for value in _NUMBER.findall(text)}


def grounded(text: str, outcome: WorkflowOutcome, question: str) -> bool:
    """True only when every factual token in `text` appears in verified evidence."""
    if not text or len(text) > 700:
        return False
    lower = text.lower()
    if any(marker in lower for marker in ("<think", "```", "select ", "find {", "{", "}")):
        return False
    source = " ".join(
        [
            json.dumps(outcome.digest, ensure_ascii=False),
            " ".join(claim for claim, _ in outcome.claims),
            outcome.body,
            outcome.lead,
        ]
    )
    vocabulary = _words(source) | _words(question) | _ALLOWED
    allowed_numbers = _numbers(source) | _numbers(question)
    if not _numbers(text).issubset(allowed_numbers):
        return False
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", text.strip()):
        tokens = _WORD.findall(sentence)
        for position, token in enumerate(tokens):
            api_like = "__" in token or bool(re.search(r"[a-z][A-Z]", token))
            proper = token[:1].isupper() and position > 0
            shouting = len(token) > 1 and token.isupper()
            if (api_like or proper or shouting) and token.lower() not in vocabulary:
                return False
    for quoted in re.findall(r"[\"“']([^\"”']{2,80})[\"”']", text):
        if quoted.lower() not in source.lower():
            return False
    return True


async def write_lead(
    provider: LLMProvider,
    settings: Settings,
    inference_slots: asyncio.Semaphore,
    question: str,
    outcome: WorkflowOutcome,
) -> tuple[str, float, str | None, bool]:
    """(lead, model_ms, limitation, model_used). Never raises for model problems."""
    if (
        not outcome.summarize
        or not outcome.verified
        or not (outcome.narrative or settings.llm_summarize_record_lists)
    ):
        return outcome.lead, 0.0, None, False
    # Prompt processing dominates on a CPU-hosted 1.7B model, so the model gets
    # only the verified claim sentences; grounded() still checks the full evidence.
    facts = "\n".join("- " + claim for claim, _ in outcome.claims[:6])[:900]
    messages = (
        ChatMessage(role="system", content=EVIDENCE_POLICY),
        ChatMessage(
            role="user",
            content="Question: " + redact_text(question)[:300] + "\nFacts:\n" + facts,
        ),
    )
    started = perf_counter()
    try:
        async with asyncio.timeout(settings.llm_summary_timeout_seconds):
            async with inference_slots:
                response = await provider.chat(messages, max_tokens=settings.llm_summary_max_tokens)
    except TimeoutError:
        return (
            outcome.lead,
            (perf_counter() - started) * 1000,
            "Qwen timed out while summarizing verified Salesforce evidence; "
            "the verified summary is shown instead.",
            True,
        )
    except LLMUnavailableError:
        return (
            outcome.lead,
            (perf_counter() - started) * 1000,
            "The local model could not summarize the verified evidence; "
            "the verified summary is shown instead.",
            True,
        )
    elapsed = (perf_counter() - started) * 1000
    text = redact_text(response.text).strip()
    if grounded(text, outcome, question):
        return text, elapsed, None, True
    return (
        outcome.lead,
        elapsed,
        "The model's wording was replaced by the verified summary because it "
        "included details not present in the Salesforce evidence.",
        True,
    )
