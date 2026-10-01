"""Recognise requests that change Salesforce, and tell RECORDS from PLATFORM.

"Create an Account" is a record operation (SObject data server). "Create a
custom object", "add a field to Account", "create a user", "assign a permission
set", "create Apex" are platform/Setup operations (Headless 360). Confusing the
two is how "create a custom object" became a failed schema read.

This module only extracts the raw request shape. Field names, values and
targets are resolved later against the live schema and records; nothing here
is trusted as a Salesforce fact.
"""

import re
from dataclasses import dataclass

# Platform (metadata / admin / development) phrasing. Checked before records.
_PLATFORM_KINDS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "CREATE_CUSTOM_OBJECT",
        re.compile(
            r"\b(create|add|make|build|define|set up|new)\b.*\b(custom object|object called"
            r"|object named)\b|\b(create|add|make|new)\b.*\b[A-Za-z]\w*__c\b.*\bobject\b",
            re.I,
        ),
    ),
    (
        "CREATE_CUSTOM_FIELD",
        re.compile(
            r"\b(add|create|make|new)\b.*\b(custom )?fields?\b.*\b(to|on)\b\s+(the\s+)?\w+",
            re.I,
        ),
    ),
    (
        "VALIDATION_RULE",
        re.compile(r"\b(create|add|make|write|define|new)\b.*\bvalidation rules?\b", re.I),
    ),
    (
        "PERMISSION_SET",
        re.compile(r"\b(create|make|new|define|clone)\b.*\bpermission sets?\b", re.I),
    ),
    (
        "CONFIGURATION",
        re.compile(
            r"\b(deploy|retrieve)\b.*\bmetadata\b|\b(change|update|modify|configure)\b.*"
            r"\b(salesforce |org |the org's )?(configuration|settings|setup)\b",
            re.I,
        ),
    ),
    (
        "ASSIGN_PERMISSION_SET",
        re.compile(r"\b(assign|grant|give|add)\b.*\bpermission sets?\b", re.I),
    ),
    (
        "USER_ADMIN",
        re.compile(
            r"\b(create|add|new|provision|freeze|unfreeze|deactivate|activate|reset)\b"
            r".*\busers?\b",
            re.I,
        ),
    ),
    (
        "DEVELOPMENT",
        re.compile(
            r"\b(create|write|add|deploy|build|generate)\b.*\b(apex|trigger|lwc|lightning web"
            r" component|visualforce|flow|named credential|platform event|connected app"
            r"|remote site)\b",
            re.I,
        ),
    ),
)

_CREATE = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?:create|add|insert|make|log|open)\s+"
    r"(?:(?:a|an|one|new|the)\s+)?(?:new\s+|test\s+|demo\s+)*"
    r"(?P<object>[A-Za-z][\w]*?)(?:s)?\b(?P<rest>.*)$",
    re.I,
)
_UPDATE = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?P<verb>update|change|set|modify|edit|rename)\s+(?P<rest>.+)$",
    re.I,
)
_DELETE = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?:delete|remove|erase|destroy|trash)\s+(?P<rest>.+)$",
    re.I,
)
_NAMED = re.compile(r"\b(?:named|called|titled)\s+['\"]?(?P<name>.+?)['\"]?\s*$", re.I)
_WITH = re.compile(r"\s+with\s+(?P<fields>.+)$", re.I)
_PRONOUN_TARGET = re.compile(r"^(?:it|its|it's|this|that|this record|that record|them)\b", re.I)


@dataclass(frozen=True)
class ActionRequest:
    kind: str  # CREATE | UPDATE | DELETE | PLATFORM
    object_word: str | None = None
    name: str | None = None
    # CREATE: "phone 555, industry Energy"; UPDATE: "<target> <field phrase>"
    fields_text: str | None = None
    value: str | None = None
    uses_context: bool = False
    platform_kind: str | None = None


def _strip(value: str) -> str:
    return value.strip().strip(" .!?\"'")


def platform_request(raw: str) -> ActionRequest | None:
    for kind, pattern in _PLATFORM_KINDS:
        if pattern.search(raw):
            return ActionRequest("PLATFORM", platform_kind=kind, fields_text=_strip(raw))
    return None


def record_request(raw: str) -> ActionRequest | None:
    text = _strip(raw)
    delete = _DELETE.match(text)
    if delete:
        rest = _strip(delete.group("rest"))
        if _PRONOUN_TARGET.match(rest):
            return ActionRequest("DELETE", uses_context=True)
        named = _NAMED.search(rest)
        # "the test Account called Demo Company" / "Account Demo Company" / "Demo Company"
        before = rest[: named.start()] if named else rest
        return ActionRequest(
            "DELETE",
            object_word=before,
            name=_strip(named.group("name")) if named else None,
            fields_text=rest,
        )
    update = _UPDATE.match(text)
    if update:
        rest = update.group("rest")
        # "<target> <field phrase> to <value>" / "the <field> of <target> to <value>"
        split = re.search(r"\s+(?:to|=|as)\s+(?P<value>.+)$", rest, re.I)
        if not split:
            return None
        left = _strip(rest[: split.start()])
        value = _strip(split.group("value"))
        uses_context = bool(_PRONOUN_TARGET.match(left))
        return ActionRequest(
            "UPDATE",
            fields_text=left,
            value=value,
            uses_context=uses_context,
        )
    create = _CREATE.match(text)
    if create:
        rest = create.group("rest")
        fields = None
        with_clause = _WITH.search(rest)
        if with_clause:
            fields = with_clause.group("fields")
            rest = rest[: with_clause.start()]
        named = _NAMED.search(rest)
        name = _strip(named.group("name")) if named else _strip(rest) or None
        # "Create a Task for John about tomorrow's meeting": keep the phrase whole.
        return ActionRequest(
            "CREATE",
            object_word=create.group("object"),
            name=name,
            fields_text=fields,
        )
    return None
