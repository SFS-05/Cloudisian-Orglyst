"""Deterministic intent routing for Salesforce questions.

The small local model is not asked to plan obvious Salesforce reads. Rules
decide the intent, target object, entity, limit and named filter; conversation
state resolves follow-ups ("it", "its Contacts"); the model is consulted only
for a genuinely ambiguous question, and only to choose between two labels.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from enum import StrEnum
from typing import Literal

from app.agent.action_intents import ActionRequest, platform_request, record_request
from app.agent.inventory import QUERY_WRITE, InventoryRequest, inventory_request, strip_context
from app.agent.metadata_intents import MetadataRequest, metadata_request


class Intent(StrEnum):
    GENERAL = "GENERAL"
    SALESFORCE_SCHEMA = "SALESFORCE_SCHEMA"
    SALESFORCE_OBJECT_SUMMARY = "SALESFORCE_OBJECT_SUMMARY"
    SALESFORCE_RECORD_QUERY = "SALESFORCE_RECORD_QUERY"
    SALESFORCE_SEARCH = "SALESFORCE_SEARCH"
    SALESFORCE_RELATIONSHIP = "SALESFORCE_RELATIONSHIP"
    SALESFORCE_AGGREGATION = "SALESFORCE_AGGREGATION"
    # Salesforce, but outside the deterministic workflows (Flow, user info,
    # permissions...): handled by the bounded model tool loop.
    SALESFORCE_OTHER = "SALESFORCE_OTHER"
    # Changes: records through the SObject server, Setup through the platform server.
    SALESFORCE_CREATE_RECORD = "SALESFORCE_CREATE_RECORD"
    SALESFORCE_UPDATE_RECORD = "SALESFORCE_UPDATE_RECORD"
    SALESFORCE_DELETE_RECORD = "SALESFORCE_DELETE_RECORD"
    SALESFORCE_PLATFORM_ACTION = "SALESFORCE_PLATFORM_ACTION"
    # Org configuration: custom objects and fields (metadata), not records.
    SALESFORCE_METADATA_CREATE = "SALESFORCE_METADATA_CREATE"
    # What changed in the org (Setup Audit Trail, high-impact grants, flows) and who
    # has access: answered by fixed, read-only queries, never by the model's choice.
    SALESFORCE_CHANGES = "SALESFORCE_CHANGES"
    SALESFORCE_ACCESS = "SALESFORCE_ACCESS"
    # Org components by kind or name (flows, Apex, permission sets, reports...):
    # fixed, read-only queries (app/agent/inventory.py).
    SALESFORCE_INVENTORY = "SALESFORCE_INVENTORY"


MUTATING_INTENTS = frozenset(
    {
        Intent.SALESFORCE_CREATE_RECORD,
        Intent.SALESFORCE_UPDATE_RECORD,
        Intent.SALESFORCE_DELETE_RECORD,
        Intent.SALESFORCE_PLATFORM_ACTION,
        Intent.SALESFORCE_METADATA_CREATE,
    }
)


@dataclass(frozen=True)
class RoutedIntent:
    intent: Intent
    object: str | None = None
    related_object: str | None = None
    entity: str | None = None
    limit: int | None = None
    filter: str | None = None
    order_by: str | None = None
    confidence: float = 1.0
    source: Literal["rules", "context", "model"] = "rules"
    clarification: str | None = None
    # Set when the rules cannot decide between GENERAL and a Salesforce entity.
    ambiguous_entity: str | None = None
    # The raw shape of a change request; resolved against schema and records later.
    action: ActionRequest | None = None
    # "with budget above 25000": (field phrase, operator, number). The field is
    # resolved against the live schema; only numeric fields are compared.
    comparison: tuple[str, str, str] | None = None
    # The raw shape of a metadata request (object / fields to create).
    metadata: MetadataRequest | None = None
    # Which org components to list, count or find by name.
    inventory: InventoryRequest | None = None

    @property
    def requires_salesforce(self) -> bool:
        return self.intent is not Intent.GENERAL


@dataclass
class ConversationFocus:
    """What follow-ups may refer to. Identifiers and names only, never records."""

    last_intent: Intent | None = None
    last_object: str | None = None
    last_entity: str | None = None
    last_entity_object: str | None = None
    last_record_ids: tuple[str, ...] = ()
    last_entities: tuple[str, ...] = field(default_factory=tuple)
    last_action: str | None = None


DEFAULT_LIMIT = 10
MAX_LIMIT = 25

# Standard objects by the words people use for them. Ambiguous English words
# ("case", "order", "task", "event", "user") only count in a data context.
_OBJECT_WORDS: dict[str, str] = {
    "account": "Account",
    "accounts": "Account",
    "customer": "Account",
    "customers": "Account",
    "client": "Account",
    "clients": "Account",
    "company": "Account",
    "companies": "Account",
    "contact": "Contact",
    "contacts": "Contact",
    "lead": "Lead",
    "leads": "Lead",
    "prospect": "Lead",
    "prospects": "Lead",
    "opportunity": "Opportunity",
    "opportunities": "Opportunity",
    "opp": "Opportunity",
    "opps": "Opportunity",
    "deal": "Opportunity",
    "deals": "Opportunity",
    "campaign": "Campaign",
    "campaigns": "Campaign",
    "contract": "Contract",
    "contracts": "Contract",
    "asset": "Asset",
    "assets": "Asset",
    "product": "Product2",
    "products": "Product2",
    "cases": "Case",
    "tickets": "Case",
    "orders": "Order",
    "tasks": "Task",
    "events": "Event",
    "users": "User",
}
_AMBIGUOUS_WORDS: dict[str, str] = {
    "case": "Case",
    "order": "Order",
    "task": "Task",
    "event": "Event",
    "user": "User",
}
_DATA_CONTEXT = re.compile(
    r"\b(object|records?|fields?|schema|my|our|open|closed|how many|count|show|list|find"
    r"|salesforce|org)\b"
)
_ORG_CUES = re.compile(
    r"\b(salesforce|sfdc|my org|our org|the org|this org|in my org|in our org|soql|sosl"
    r"|metadata|sobjects?|custom objects?|custom fields?|records?|picklists?|page layouts?"
    r"|record types?|validation rules?|apex|triggers?|flows?|profiles?|permission sets?"
    r"|permissions?)\b"
)
_OTHER_CUES = re.compile(
    r"\b(flows?|apex|triggers?|permission sets?|permissions?|profiles?|who am i|my user"
    r"|user info|org info|depends on|dependenc(?:y|ies)|field usage|impact of|affected)\b"
)
# Org-level change questions. Generic "records changed today" stays a record query.
_CHANGES = re.compile(
    r"\b(?:what(?:'s| has| have)? (?:recently )?changed|what changed|recent changes?|what happened"
    r"|needs? attention|(?:security|permission|access|setup|flow|automation|metadata) changes?"
    r"|(?:security|permissions?|access|setup|flows?|automation|metadata) (?:has |have )?changed"
    r"|who gained (?:access|admin|modify all data|view all data)"
    r"|(?:any|new) high[- ]impact (?:permission|access|grants?))\b"
)
_WHO_CAN = re.compile(
    r"^(?:who|which users?) (?:can|could) (read|see|view|access|edit|update|create|delete)"
    r"\s+(?:the\s+)?([a-z][a-z0-9_]*)"
)
# The system permissions an access question can name, as PermissionSet field suffixes.
SYSTEM_PERMISSIONS = {
    "modify all data": "ModifyAllData",
    "view all data": "ViewAllData",
    "manage users": "ManageUsers",
    "customize application": "CustomizeApplication",
    "author apex": "AuthorApex",
}
_WHO_HAS = re.compile(
    r"^(?:who|which users?) (?:has|have) (?:the\s+)?(" + "|".join(SYSTEM_PERMISSIONS) + r")\b"
)
_GREETING = re.compile(
    r"^(hi|hey|hello|help|thanks|thank you|good (morning|afternoon|evening))\b"
    r"|what can you do|how can you help|can (you|u) help"
)
_CONCEPT = re.compile(
    r"^(?:what(?:\s+is|\s+are|\'s)|explain|define|describe)\s+(?:an?\s+)?"
    r"(?:salesforce\s+)?(?:custom objects?|custom fields?|objects?|fields?|picklists?"
    r"|lookups?|lookup fields?|master[- ]detail(?: relationships?)?|validation rules?"
    r"|permission sets?|profiles?|roles?|record types?|page layouts?|flows?|apex"
    r"|triggers?|soql|sosl|metadata|sandbox(?:es)?|governor limits?|sharing rules?)"
    r"\s*(?:in salesforce)?\s*\??$"
)
# Salesforce itself, its products and platform terms: "What is Salesforce?" is
# knowledge, not a question about the connected org.
_PRODUCT_TOPIC = re.compile(
    r"^(?:what(?:\s+is|\s+are|'s)|explain|define|describe|tell me about|teach me about"
    r"|give me an overview of)\s+(?:an?\s+|the\s+)?(?:salesforce(?:'s)?\s+)?"
    r"(?:salesforce(?:\.com| crm| platform| org| ecosystem)?|sfdc|crm|agentforce"
    r"|einstein(?: ai| gpt| copilot)?|lightning(?: experience| web components?| components?"
    r"| app builder)?|lwc|aura(?: components?)?|visualforce|apex(?: classes?| code)?"
    r"|(?:sales|service|marketing|commerce|experience|data|health|education|nonprofit"
    r"|financial services|industries) cloud|tableau|slack|mulesoft|heroku|trailhead"
    r"|appexchange|(?:rest|soap|bulk|metadata|tooling|streaming|pub/sub) api|platform events?"
    r"|change data capture|omnistudio|cpq|field service|chatter|reports?|dashboards?"
    r"|queues?|public groups?|sharing(?: settings| model)?|org(?:-wide defaults)?|owd"
    r"|multi-?tenan(?:t|cy)(?: architecture)?|my domain|connected apps?|external client apps?"
    r"|named credentials?|scratch orgs?|devops center|salesforce dx|sfdx|sf cli"
    r"|unlocked packages?|managed packages?|change sets?|deployments?)"
    r"(?:\s+in salesforce)?\s*[?.!]*$"
)
# How things work or are done: answered from knowledge unless the question
# points at this org's data (see _ORG_SPECIFIC).
_HOW_TO = re.compile(
    r"^(?:how (?:do|does|can|should|would|is|are)\b"
    r"|how to\b|why (?:do|does|is|are|should|would)\b"
    r"|what(?:'s| is| are) the (?:difference|differences|best way|best practices?|purpose"
    r"|benefits?|advantages?|use of)\b|what does .{1,60} mean\b|difference between\b"
    r"|best practices?\b|when (?:should|do) (?:i|we|you)\b)"
)
_ORG_SPECIFIC = re.compile(
    r"\b(?:my|our|this|the) (?:org|instance|environment|sandbox)\b|\b(?:my|our)\b"
    r"|\bhow many\b|\bcount\b|\bnumber of\b"
    r"|\bwho (?:has|have|can|changed|created|modified|owns|is)\b|\bwhich (?:users?|records?)\b"
    r"|\b(?:today|yesterday|recently|this week|last week|this month|last month)\b"
    r"|\b(?:show|list|give) me\b|\b[0-9a-z]{3}[0-9a-z]{12}(?:[0-9a-z]{3})?\b"
)
# With an object named, these ask for the org's own records or schema.
_DATA_VERBS = re.compile(
    r"\b(?:see|view|find|get|list|show|query|count|pull|look up|related|relationships?"
    r"|fields?|records?)\b"
)
_GENERAL_LEAD = re.compile(
    r"^(what is|what's|what are|explain|define|describe|how does|how do|how to|why|write"
    r"|tell me about|teach me|give me an overview of)\b"
)
_NUMBER_WORDS = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "fifteen": 15,
    "twenty": 20,
    "twenty-five": 25,
}
_LIMIT = re.compile(
    r"\b(?:first|top|last|latest|newest|recent|oldest)?\s*"
    r"(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty(?:-five)?)\b"
    r"(?=\s+(?:\w+\s+){0,2}\w)"
)
_PRONOUN = re.compile(r"\b(it|its|it's|this|that|them|they|their|these|those)\b")
_ENTITY_AFTER = re.compile(
    r"\b(?:related to|belonging to|belongs to|belong to|associated with|linked to|under"
    r"|for|of|at|from|on)\s+(?:the\s+)?(?:account\s+|company\s+|customer\s+)?"
    r"['\"]?([A-Za-z0-9][\w&.,'\- ]{0,78}?)['\"]?"
    r"(?:\s+(?:account|company|customer|record))?\s*[?.!]*$",
    re.IGNORECASE,
)
_SEARCH = re.compile(
    r"^(?:please\s+)?(?:find|search(?:\s+for)?|look\s*up|lookup|locate)\s+(?:me\s+)?"
    r"(?:the\s+|a\s+|an\s+)?(.+?)\s*[?.!]*$",
    re.IGNORECASE,
)
_SHOW_ENTITY = re.compile(
    r"^(?i:please\s+)?(?i:show|open|pull up|get)\s+(?i:me\s+)?(?i:the\s+)?"
    r"([A-Z][\w&.,'\-]*(?:\s+[A-Z][\w&.,'\-]*){0,4})\s*[?.!]*$"
)
_ABOUT_ENTITY = re.compile(
    r"^(?i:tell me about|who is|what do we know about|details (?:on|about|for))"
    r"\s+(?i:the\s+)?([A-Z][\w&.,'\-]*(?:\s+[A-Z][\w&.,'\-]*){0,4})\s*[?.!]*$"
)
# "Find Accounts containing Acme": the object words and connector are not the term.
_SEARCH_CONNECTOR = re.compile(
    r"^(?:\w+\s+){0,2}?(?:containing|named|called|matching|like|with (?:the )?name)\s+",
    re.IGNORECASE,
)
_NAMED_FILTER = re.compile(
    r"\b(?:named|called|with (?:the )?name)\s+['\"]?(.+?)['\"]?\s*[?.!]*$", re.IGNORECASE
)
_BY_FIELD = re.compile(r"\bby\s+([a-z][a-z0-9 _]{1,40}?)\s*[?.!]*$")
_RANKING = re.compile(r"\b(top|best|biggest|largest|highest|most valuable|leading)\b")
_FILTERS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("won", re.compile(r"\bwon\b")),
    ("lost", re.compile(r"\blost\b")),
    ("open", re.compile(r"\b(open|active|in progress|pending|unconverted)\b")),
    ("closed", re.compile(r"\b(closed|resolved|completed|converted)\b")),
    ("escalated", re.compile(r"\bescalated\b")),
    ("created_today", re.compile(r"\bcreated today\b|\btoday'?s\b")),
    ("created_this_week", re.compile(r"\b(created )?this week\b")),
    ("created_this_month", re.compile(r"\b(created )?this month\b")),
    ("created_last_month", re.compile(r"\b(created )?last month\b")),
    ("created_this_year", re.compile(r"\b(created )?this year\b")),
    ("recent", re.compile(r"\b(recent|recently|latest|newest|last)\b")),
    ("oldest", re.compile(r"\boldest\b")),
)


def _normalize(question: str) -> str:
    return " ".join(question.lower().replace("’", "'").split())


def find_objects(text: str, known: Mapping[str, str] | None = None) -> list[str]:
    """Salesforce objects mentioned, in order of appearance."""
    lower = _normalize(text)
    words = re.findall(r"[a-z0-9_]+(?:__c)?", lower)
    data_context = bool(_DATA_CONTEXT.search(lower))
    found: list[str] = []
    for index, word in enumerate(words):
        api = _OBJECT_WORDS.get(word)
        if api is None and data_context:
            api = _AMBIGUOUS_WORDS.get(word)
        if api is None and known:
            api = known.get(word) or known.get(word.rstrip("s"))
            # A custom-object label only counts in a data context ("Adam records").
            if api and not data_context:
                api = None
        if api is None and word.endswith("__c"):
            api = word  # an explicit API name the schema step will validate
        if api and api not in found:
            # "account owner", "contact email": still that object.
            found.append(api)
        del index
    return found


def _limit(lower: str) -> int | None:
    match = _LIMIT.search(lower)
    if not match:
        return None
    raw = match.group(1)
    value = _NUMBER_WORDS.get(raw) or int(raw)
    return max(1, value)


_COMPARISON = re.compile(
    r"\b(?:with|where|whose|having|that have)\s+(?:an?\s+|the\s+)?(?P<field>[a-z][a-z_ ]{0,40}?)"
    r"\s+(?:is\s+|are\s+)?(?P<op>above|over|greater than|more than|higher than|at least|below"
    r"|under|less than|lower than|at most|>=|<=|>|<|=|equal to|equals)\s+\$?"
    r"(?P<value>\d[\d,]*(?:\.\d+)?)(?P<unit>[km])?\b"
)
_OPERATORS = {
    "above": ">",
    "over": ">",
    "greater than": ">",
    "more than": ">",
    "higher than": ">",
    "at least": ">=",
    "below": "<",
    "under": "<",
    "less than": "<",
    "lower than": "<",
    "at most": "<=",
    ">=": ">=",
    "<=": "<=",
    ">": ">",
    "<": "<",
    "=": "=",
    "equal to": "=",
    "equals": "=",
}


def _comparison(lower: str) -> tuple[str, str, str] | None:
    match = _COMPARISON.search(lower)
    if not match:
        return None
    number = float(match.group("value").replace(",", ""))
    number *= {"k": 1_000, "m": 1_000_000}.get(match.group("unit") or "", 1)
    value = str(int(number)) if number.is_integer() else str(number)
    return match.group("field").strip(), _OPERATORS[match.group("op")], value


def _filter(lower: str) -> str | None:
    for name, pattern in _FILTERS:
        if pattern.search(lower):
            return name
    return None


def _clean_entity(value: str) -> str | None:
    entity = value.strip(" \"'.,?!")
    entity = re.sub(
        r"\s+(accounts?|companies|company|customers?|records?)$", "", entity, flags=re.I
    )
    if not entity or entity.lower() in {"it", "them", "this", "that", "me", "us", "salesforce"}:
        return None
    return entity[:80]


class SalesforceIntentRouter:
    """Rules first; conversation focus second; the model only when ambiguous."""

    def _route_change(
        self,
        raw: str,
        focus: ConversationFocus,
        known_objects: Mapping[str, str] | None,
    ) -> RoutedIntent | None:
        # Metadata before records: "Create Project__c" is an object, not a row.
        metadata = metadata_request(raw)
        if metadata is not None:
            object_word = metadata.object_word
            if metadata.uses_context and focus.last_object:
                object_word = focus.last_object
            return RoutedIntent(
                Intent.SALESFORCE_METADATA_CREATE,
                object=object_word,
                source="context" if metadata.uses_context else "rules",
                metadata=metadata,
            )
        platform = platform_request(raw)
        if platform is not None:
            return RoutedIntent(Intent.SALESFORCE_PLATFORM_ACTION, action=platform)
        request = record_request(raw)
        if request is None:
            return None
        if request.kind == "CREATE":
            api = _object_for(request.object_word, known_objects)
            if api is None:
                return None  # "Create a Python script..." is not a Salesforce record
            return RoutedIntent(
                Intent.SALESFORCE_CREATE_RECORD, object=api, entity=request.name, action=request
            )
        if request.kind == "UPDATE":
            hint = _object_for(request.fields_text, known_objects)
            if request.uses_context:
                return RoutedIntent(
                    Intent.SALESFORCE_UPDATE_RECORD,
                    object=focus.last_entity_object or hint,
                    entity=focus.last_entity,
                    source="context",
                    action=request,
                )
            return RoutedIntent(Intent.SALESFORCE_UPDATE_RECORD, object=hint, action=request)
        if request.uses_context:
            return RoutedIntent(
                Intent.SALESFORCE_DELETE_RECORD,
                object=focus.last_entity_object,
                entity=focus.last_entity,
                source="context",
                action=request,
            )
        hint = _object_for(request.object_word, known_objects)
        name = request.name or _name_after_object(request.fields_text or "", known_objects)
        return RoutedIntent(
            Intent.SALESFORCE_DELETE_RECORD, object=hint, entity=name or None, action=request
        )

    def _route_access(
        self, lower: str, known_objects: Mapping[str, str] | None
    ) -> RoutedIntent | None:
        held = _WHO_HAS.search(lower)
        if held:
            return RoutedIntent(Intent.SALESFORCE_ACCESS, entity=SYSTEM_PERMISSIONS[held.group(1)])
        can = _WHO_CAN.search(lower)
        if can:
            api = _object_for(can.group(2), known_objects)
            if api is None:
                return None
            rights = {"edit": "Edit", "update": "Edit", "create": "Create", "delete": "Delete"}
            return RoutedIntent(
                Intent.SALESFORCE_ACCESS, object=api, filter=rights.get(can.group(1), "Read")
            )
        return None

    def route(
        self,
        question: str,
        focus: ConversationFocus | None = None,
        known_objects: Mapping[str, str] | None = None,
    ) -> RoutedIntent:
        focus = focus or ConversationFocus()
        # The popup may append the page the user is on ("(Context: I am looking at the
        # Account record 001... in Salesforce.)"). The question is routed on its own words;
        # the page only says what "this" / "it" means.
        full = " ".join(question.split())
        whole = _normalize(question)
        raw = strip_context(full)
        lower = _normalize(raw)
        objects = find_objects(lower, known_objects)
        pronoun = bool(_PRONOUN.search(lower))
        if pronoun and not objects and len(whole) > len(lower):
            objects = find_objects(whole[len(lower) :], known_objects)
        in_salesforce_conversation = focus.last_intent not in {None, Intent.GENERAL}

        if _GREETING.search(lower) and not objects:
            return RoutedIntent(Intent.GENERAL)
        # "What is a custom object?" is a concept, not a question about this org.
        if _CONCEPT.match(lower) or _PRODUCT_TOPIC.match(lower):
            return RoutedIntent(Intent.GENERAL)
        # "How do flows work?", "How do I create a validation rule?": knowledge. A
        # question that names this org's data ("in my org", "how many", a record Id,
        # "show me Accounts") still goes to Salesforce, as does a follow-up on it.
        if (
            _HOW_TO.match(lower)
            and not _ORG_SPECIFIC.search(lower)
            and not (objects and _DATA_VERBS.search(lower))
            and not (pronoun and in_salesforce_conversation)
        ):
            return RoutedIntent(Intent.GENERAL)

        # "Write a query for ...": SOQL for a component or an object, never a Setup change
        # ("write ... flow" is not "build a flow"). Without a subject, the model writes it.
        if QUERY_WRITE.search(lower):
            asked = inventory_request(whole, full)
            if asked is not None:
                return RoutedIntent(Intent.SALESFORCE_INVENTORY, inventory=asked)
            if objects:
                return RoutedIntent(
                    Intent.SALESFORCE_RECORD_QUERY,
                    object=objects[0],
                    limit=_limit(lower),
                    filter=_filter(lower),
                    comparison=_comparison(lower),
                )
            return RoutedIntent(Intent.GENERAL)

        # Changes first: a create/update/delete must never fall into a read path.
        changed = self._route_change(raw, focus, known_objects)
        if changed is not None:
            return changed

        # Who has access, and what changed in the org: fixed read-only workflows.
        access = self._route_access(lower, known_objects)
        if access is not None:
            return access
        if _CHANGES.search(lower):
            return RoutedIntent(Intent.SALESFORCE_CHANGES, filter=_change_focus(lower))

        # "Which flows are active?", "Is there a flow named X?": fixed component queries.
        inventory = inventory_request(whole, full)
        if inventory is not None:
            if objects:
                inventory = replace(inventory, object=objects[0])
            return RoutedIntent(Intent.SALESFORCE_INVENTORY, inventory=inventory)

        # Flow, Apex, permissions, identity: bounded model tool loop.
        if _OTHER_CUES.search(lower) and not re.search(r"\bfields?\b", lower):
            return RoutedIntent(Intent.SALESFORCE_OTHER, object=objects[0] if objects else None)

        # Follow-ups: "it" means the last object or record we talked about.
        context_object = focus.last_object if (pronoun and in_salesforce_conversation) else None
        context_entity = (
            focus.last_entity
            if pronoun and in_salesforce_conversation and focus.last_entity
            else None
        )

        # Fields / schema.
        if re.search(r"\b(fields?|schema|columns?|attributes)\b", lower) and (
            objects or context_object
        ):
            target = objects[0] if objects else context_object
            return RoutedIntent(
                Intent.SALESFORCE_SCHEMA,
                object=target,
                source="rules" if objects else "context",
                confidence=0.99 if objects else 0.9,
            )

        # Schema-level relationship between two objects.
        if re.search(r"\brelationships?\b|\brelated\b.*\bobjects?\b", lower) and len(objects) >= 2:
            return RoutedIntent(
                Intent.SALESFORCE_RELATIONSHIP,
                object=objects[0],
                related_object=objects[1],
                confidence=0.95,
            )

        counting = bool(re.search(r"\b(how many|count|number of|total number)\b", lower))

        # Child records of a named parent: "Contacts related to Acme",
        # "What Contacts does it have?", "How many Contacts belong to Acme?".
        child = next((name for name in objects if name != "Account"), None)
        if child and not re.search(r"\bfields?\b", lower):
            entity_match = _ENTITY_AFTER.search(raw)
            entity = _clean_entity(entity_match.group(1)) if entity_match else None
            if entity and find_objects(entity, known_objects) == [child]:
                entity = None
            if (
                entity is None
                and context_entity
                and re.search(r"\b(does|do|has|have|for|of|related|belong|its|their)\b", lower)
            ):
                return RoutedIntent(
                    Intent.SALESFORCE_AGGREGATION if counting else Intent.SALESFORCE_RELATIONSHIP,
                    object=focus.last_entity_object or "Account",
                    related_object=child,
                    entity=context_entity,
                    limit=_limit(lower),
                    source="context",
                    confidence=0.9,
                )
            if entity and re.search(
                r"\b(related to|belong|associated with|linked to|under|for|of|at)\b", lower
            ):
                return RoutedIntent(
                    Intent.SALESFORCE_AGGREGATION if counting else Intent.SALESFORCE_RELATIONSHIP,
                    object="Account",
                    related_object=child,
                    entity=entity,
                    limit=_limit(lower),
                    confidence=0.95,
                )

        target = objects[0] if objects else context_object
        if (
            target is None
            and counting
            and focus.last_intent is Intent.SALESFORCE_RELATIONSHIP
            and focus.last_entity
            and focus.last_object
            and focus.last_object != focus.last_entity_object
        ):
            # "How many are there?" right after "Show its Contacts": the same
            # parent's children, not every record of that object in the org.
            return RoutedIntent(
                Intent.SALESFORCE_AGGREGATION,
                object=focus.last_entity_object or "Account",
                related_object=focus.last_object,
                entity=focus.last_entity,
                source="context",
                confidence=0.9,
            )
        if target is None and counting and in_salesforce_conversation:
            # "How many are there?" right after talking about an object.
            target = focus.last_object

        if counting and target:
            return RoutedIntent(
                Intent.SALESFORCE_AGGREGATION,
                object=target,
                filter=_filter(lower),
                source="rules" if objects else "context",
                confidence=0.98,
            )

        # Object overview: "Tell me about the Account object".
        if (
            target
            and re.search(
                r"\b(tell me about|describe|overview|summari[sz]e|explain|what is|what's)\b", lower
            )
            and not re.search(r"\b(show|list|records?)\b", lower)
        ):
            return RoutedIntent(
                Intent.SALESFORCE_OBJECT_SUMMARY,
                object=target,
                source="rules" if objects else "context",
                confidence=0.97,
            )

        # Explicit search: "Find Acme", "Find Acme accounts".
        search = _SEARCH.match(raw)
        if search:
            term = _clean_entity(_SEARCH_CONNECTOR.sub("", search.group(1)))
            if term and not (
                objects and find_objects(term, known_objects) == objects and len(term.split()) == 1
            ):
                return RoutedIntent(
                    Intent.SALESFORCE_SEARCH,
                    object=objects[0] if objects else None,
                    entity=term,
                    confidence=0.95,
                )

        # "Show me Accounts named Acme": a name filter is a search, not a list.
        named = _NAMED_FILTER.search(raw)
        if target and named and objects:
            return RoutedIntent(
                Intent.SALESFORCE_SEARCH,
                object=objects[0],
                entity=_clean_entity(named.group(1)),
                confidence=0.95,
            )

        # Record lists: "Show me the first 10 Accounts", "What are our open Opportunities?"
        if target and (
            re.search(r"\b(show|list|get|display|give me|what are|which|see|view|pull)\b", lower)
            or objects
            and lower.rstrip("?.!").endswith(tuple(w for w in _OBJECT_WORDS))
        ):
            by_field = _BY_FIELD.search(lower)
            if _RANKING.search(lower) and not by_field:
                return RoutedIntent(
                    Intent.SALESFORCE_RECORD_QUERY,
                    object=target,
                    limit=_limit(lower),
                    clarification=(
                        f"What should rank the top {target} records — for example "
                        "annual revenue, amount, or created date?"
                    ),
                    confidence=0.9,
                )
            return RoutedIntent(
                Intent.SALESFORCE_RECORD_QUERY,
                object=target,
                limit=_limit(lower),
                filter=_filter(lower),
                comparison=_comparison(lower),
                order_by=by_field.group(1).strip() if by_field else None,
                source="rules" if objects else "context",
                confidence=0.97,
            )

        # "Show me Acme." is a record lookup, not a general question.
        show = _SHOW_ENTITY.match(raw)
        if show and not objects:
            entity = _clean_entity(show.group(1))
            if entity:
                return RoutedIntent(Intent.SALESFORCE_SEARCH, entity=entity, confidence=0.9)

        # "Tell me about Acme." could be an org record or general knowledge.
        about = _ABOUT_ENTITY.match(raw)
        if about and not objects:
            entity = _clean_entity(about.group(1))
            if entity:
                return RoutedIntent(
                    Intent.GENERAL,
                    ambiguous_entity=entity,
                    confidence=0.5,
                )

        if objects or _ORG_CUES.search(lower):
            return RoutedIntent(Intent.SALESFORCE_OTHER, object=target, confidence=0.7)
        if context_object and not _GENERAL_LEAD.search(lower):
            return RoutedIntent(Intent.SALESFORCE_OTHER, object=context_object, source="context")
        return RoutedIntent(Intent.GENERAL)


def _change_focus(lower: str) -> str:
    """Which changes a question is about: security, automation, metadata, or all."""
    if re.search(r"\b(security|permission|access|admin|high[- ]impact|gained)\b", lower):
        return "security"
    if re.search(r"\b(flows?|automation)\b", lower):
        return "automation"
    if re.search(r"\b(metadata|setup|fields?|objects?)\b", lower):
        return "metadata"
    return "all"


def _object_for(word: str | None, known: Mapping[str, str] | None) -> str | None:
    """The object named by a single word in a change request ("Account", "Tasks")."""
    if not word:
        return None
    for token in re.findall(r"[A-Za-z][A-Za-z0-9_]*", word):
        lower = token.lower()
        api = _OBJECT_WORDS.get(lower) or _AMBIGUOUS_WORDS.get(lower)
        if api is None and lower.endswith("s"):
            api = _OBJECT_WORDS.get(lower[:-1]) or _AMBIGUOUS_WORDS.get(lower[:-1])
        if api is None and known:
            api = known.get(lower) or known.get(lower.rstrip("s"))
        if api is None and lower.endswith("__c"):
            api = token  # keep the user's casing; the schema read validates it
        if api:
            return api
    return None


def _name_after_object(text: str, known: Mapping[str, str] | None) -> str:
    """ "Account Demo Company" -> "Demo Company"; "AI Agent Demo Test" stays whole.

    Only words *before* an object word are descriptors ("the test Account");
    a record name is never edited, because names contain ordinary words.
    """
    words = text.split()
    for index, word in enumerate(words):
        if _object_for(word, known) is not None:
            return " ".join(words[index + 1 :]).strip(" .!?\"'")
    if words and words[0].lower() in {"the", "a", "an"}:
        words = words[1:]
    return " ".join(words).strip(" .!?\"'")


AMBIGUITY_PROMPT = """Classify one term from a user's question. /no_think
The user is chatting with an assistant connected to their company's Salesforce CRM.
Answer "crm" if the term is most likely a customer, company, person, deal or record
stored in their CRM. Answer "general" if it is a well-known concept, technology,
product, place, public figure or topic of general knowledge.
Reply with JSON only: {"label":"crm"} or {"label":"general"}."""
