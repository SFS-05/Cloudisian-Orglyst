"""Deterministic routing: general questions stay general, obvious reads need no model."""

import pytest

from app.agent.intent import ConversationFocus, Intent, SalesforceIntentRouter

route = SalesforceIntentRouter().route


@pytest.mark.parametrize(
    "question",
    [
        "What is Kubernetes?",
        "Explain Kubernetes to me.",
        "Explain machine learning.",
        "What is Docker?",
        "Explain microservices.",
        "How does TCP work?",
        "Write a Python function to reverse a string.",
        "hello",
        "In that case, what should I do?",
    ],
)
def test_general_questions_never_route_to_salesforce(question):
    routed = route(question)
    assert routed.intent is Intent.GENERAL
    assert not routed.requires_salesforce
    assert routed.ambiguous_entity is None


@pytest.mark.parametrize(
    "question",
    [
        "What is salesforce",
        "What is Salesforce?",
        "Tell me about Salesforce",
        "Explain Agentforce",
        "What is Service Cloud?",
        "What are dashboards?",
        "What is apex",
        "How do flows work?",
        "How does sharing work in Salesforce?",
        "How do I create a validation rule on Account?",
        "How do I export Accounts?",
        "Why do we need permission sets?",
        "What is the difference between a profile and a permission set?",
        "How do triggers work in Apex?",
    ],
)
def test_salesforce_knowledge_is_answered_by_the_model_not_the_org(question):
    """Knowing what Salesforce or a feature is, or how to do something, needs no org data."""
    routed = route(question)
    assert routed.intent is Intent.GENERAL
    assert not routed.requires_salesforce
    assert routed.ambiguous_entity is None


@pytest.mark.parametrize(
    "question",
    [
        "How does sharing work in my org?",
        "Which flows are active in my org?",
        "List the flows in this org",
        "Show my flows",
        "How are my Opportunities doing?",
        "How can I see the fields on Account?",
        "What permission sets does John have?",
        "Who am I in Salesforce?",
    ],
)
def test_questions_about_this_org_still_read_salesforce(question):
    assert route(question).requires_salesforce


@pytest.mark.parametrize(
    "question,intent,obj",
    [
        ("What fields does the Account object have?", Intent.SALESFORCE_SCHEMA, "Account"),
        ("What fields does Account have?", Intent.SALESFORCE_SCHEMA, "Account"),
        ("Tell me about the Account object.", Intent.SALESFORCE_OBJECT_SUMMARY, "Account"),
        ("Show me the first 10 Accounts.", Intent.SALESFORCE_RECORD_QUERY, "Account"),
        ("Show me Accounts", Intent.SALESFORCE_RECORD_QUERY, "Account"),
        ("How many Accounts are in my org?", Intent.SALESFORCE_AGGREGATION, "Account"),
        ("How many Accounts are there?", Intent.SALESFORCE_AGGREGATION, "Account"),
        ("How many customers do we have?", Intent.SALESFORCE_AGGREGATION, "Account"),
        ("What are our open Opportunities?", Intent.SALESFORCE_RECORD_QUERY, "Opportunity"),
        ("How many open Opportunities do we have?", Intent.SALESFORCE_AGGREGATION, "Opportunity"),
        ("Find Acme.", Intent.SALESFORCE_SEARCH, None),
        ("Show me Acme.", Intent.SALESFORCE_SEARCH, None),
        ("Show me Contacts related to Acme.", Intent.SALESFORCE_RELATIONSHIP, "Account"),
        (
            "What is the relationship between Account and Contact?",
            Intent.SALESFORCE_RELATIONSHIP,
            "Account",
        ),
        ("Who am I in Salesforce?", Intent.SALESFORCE_OTHER, None),
    ],
)
def test_salesforce_questions_route_deterministically(question, intent, obj):
    routed = route(question)
    assert routed.intent is intent
    assert routed.object == obj
    assert routed.source == "rules"


def test_first_n_sets_a_limit_and_never_asks_for_a_ranking():
    routed = route("Show me the first 10 Accounts.")
    assert routed.limit == 10 and routed.clarification is None


def test_top_without_a_ranking_field_is_the_only_clarification():
    assert route("Show me the top 10 Accounts.").clarification
    ranked = route("Show me the top 10 Accounts by annual revenue.")
    assert ranked.clarification is None and ranked.order_by == "annual revenue"


def test_search_strips_object_words_and_connectors():
    routed = route("Find Accounts containing Acme.")
    assert routed.entity == "Acme" and routed.object == "Account"


def test_relationship_and_count_bind_to_the_named_parent():
    related = route("Show me Contacts related to Acme.")
    assert (related.related_object, related.entity) == ("Contact", "Acme")
    counted = route("How many Contacts belong to Acme?")
    assert counted.intent is Intent.SALESFORCE_AGGREGATION
    assert (counted.related_object, counted.entity) == ("Contact", "Acme")


def test_follow_ups_resolve_it_from_conversation_focus():
    about = ConversationFocus(last_intent=Intent.SALESFORCE_OBJECT_SUMMARY, last_object="Account")
    fields = route("How many fields does it have?", about)
    assert (fields.intent, fields.object, fields.source) == (
        Intent.SALESFORCE_SCHEMA,
        "Account",
        "context",
    )
    assert route("How many are there?", about).object == "Account"
    acme = ConversationFocus(
        last_intent=Intent.SALESFORCE_SEARCH,
        last_object="Account",
        last_entity="Acme",
        last_entity_object="Account",
    )
    contacts = route("What Contacts does it have?", acme)
    assert (contacts.intent, contacts.entity, contacts.related_object) == (
        Intent.SALESFORCE_RELATIONSHIP,
        "Acme",
        "Contact",
    )


def test_pronouns_do_not_leak_salesforce_context_into_general_chat():
    focus = ConversationFocus(last_intent=Intent.GENERAL)
    assert route("How does it work?", focus).intent is Intent.GENERAL


def test_only_tell_me_about_a_proper_noun_is_ambiguous():
    assert route("Tell me about Acme.").ambiguous_entity == "Acme"
    assert route("What is Kubernetes?").ambiguous_entity is None
