"""Recognise Salesforce METADATA requests: custom objects and custom fields.

"Create a Project record" changes data; "Create a custom object called Project"
and "Add a Priority picklist to Project" change the org's configuration. The two
must never be confused, and neither may fall into the general-knowledge path.

Everything here is deterministic parsing of the user's words into a request
shape. Names are turned into valid API names, types and picklist values that
the user did not state are *inferred and marked as inferred*, so the preview
shows exactly what will be created before anyone confirms it. Nothing here is a
Salesforce fact: the object and fields are checked against the org at planning.
"""

import re
from dataclasses import dataclass, field

# Type words, as people say them -> Salesforce field type.
TYPE_WORDS: dict[str, str] = {
    "currency": "Currency",
    "money": "Currency",
    "amount": "Currency",
    "number": "Number",
    "numeric": "Number",
    "integer": "Number",
    "decimal": "Number",
    "percent": "Percent",
    "percentage": "Percent",
    "date": "Date",
    "datetime": "DateTime",
    "timestamp": "DateTime",
    "checkbox": "Checkbox",
    "boolean": "Checkbox",
    "flag": "Checkbox",
    "text": "Text",
    "string": "Text",
    "textarea": "LongTextArea",
    "email": "Email",
    "phone": "Phone",
    "url": "Url",
    "picklist": "Picklist",
    "dropdown": "Picklist",
    "lookup": "Lookup",
    "reference": "Lookup",
    "relationship": "Lookup",
}
# Type words that are also natural parts of a field's name ("Start Date").
_NAME_TYPES = {"date", "datetime", "email", "phone", "url"}
# Name-based inference, only when the user named no type (marked as inferred).
_INFER: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"date$|\bdate\b|deadline|due"), "Date"),
    (re.compile(r"budget|amount|cost|price|revenue|fee|salary|value"), "Currency"),
    (re.compile(r"status|stage|priority|category|type|phase|level|tier"), "Picklist"),
    (re.compile(r"percent|rate|probability|discount"), "Percent"),
    (re.compile(r"count|quantity|qty|hours|days|number|score|size"), "Number"),
    (re.compile(r"email"), "Email"),
    (re.compile(r"phone|mobile"), "Phone"),
    (re.compile(r"website|url|link"), "Url"),
    (re.compile(r"^is |active|enabled|done|complete|approved"), "Checkbox"),
    (re.compile(r"description|notes|comments|details|summary"), "LongTextArea"),
)
DEFAULT_PICKLISTS: dict[str, tuple[str, ...]] = {
    "status": ("Planned", "In Progress", "Completed"),
    "priority": ("High", "Medium", "Low"),
    "stage": ("New", "In Progress", "Closed"),
    "phase": ("Planning", "Execution", "Closure"),
}

_TYPE_ALTERNATION = "|".join(sorted(TYPE_WORDS, key=len, reverse=True))
_METADATA_WORDS = re.compile(
    rf"\b(?:custom )?fields?\b|\b(?:{_TYPE_ALTERNATION})\b|\b[A-Za-z]\w*__c\b", re.I
)
_CREATE_OBJECT = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?:create|add|make|build|define|set up|new)\s+"
    r"(?:(?:a|an|the|new)\s+)*(?:(?:custom|new)\s+)*(?:object|entity|table)\b"
    r"(?:\s+(?:called|named|for))?\s*(?P<name>[A-Za-z][\w ]*?)?"
    r"(?:\s+(?:with|having|that has)\b[\s:]*(?P<fields>.+))?$",
    re.I | re.S,
)
_CREATE_API_NAME = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?:create|add|make|build|define|new)\s+"
    r"(?:(?:a|an|the|new|custom)\s+)*(?P<name>[A-Za-z]\w*__c)(?:\s+object)?"
    r"(?:\s+(?:with|having|that has)\b[\s:]*(?P<fields>.+))?$",
    re.I | re.S,
)
_ADD_FIELDS = re.compile(
    r"^(?:please\s+)?(?:can you\s+)?(?:add|create|make|define|put)\s+(?P<fields>.+?)"
    r"(?:\s+(?:to|on|onto|for|in)\s+(?:the\s+)?(?P<object>[A-Za-z]\w*?)(?:\s+object)?)?$",
    re.I | re.S,
)
_LOOKUP_FROM_TO = re.compile(
    r"^(?:please\s+)?(?:add|create)\s+(?:a|an|the)?\s*(?:lookup|relationship|reference)"
    r"(?:\s+field)?\s+from\s+(?P<source>[A-Za-z]\w*?)\s+to\s+(?P<target>[A-Za-z]\w*)$",
    re.I,
)
_PICKLIST_VALUES = re.compile(
    r"\s*(?:\((?P<paren>[^)]*)\)|(?:with\s+)?(?:values?|options?)\s*:?\s*(?P<listed>.+))$", re.I
)
_LOOKUP_TARGET = re.compile(r"\b(?:lookup|reference|relationship)\s+(?:to|of|on)\s+(\w+)", re.I)


@dataclass
class FieldRequest:
    label: str
    api_name: str
    type: str
    picklist_values: tuple[str, ...] = ()
    reference_to: str | None = None
    inferred_type: bool = False
    default_values: bool = False


@dataclass
class MetadataRequest:
    """CREATE_OBJECT (optionally with fields) or ADD_FIELDS to an object."""

    kind: str
    object_word: str | None = None
    fields: list[FieldRequest] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    uses_context: bool = False


def api_name(label: str) -> str:
    """ "Start Date" -> Start_Date__c; "Budget__c" stays."""
    if label.endswith("__c"):
        return label
    words = re.findall(r"[A-Za-z0-9]+", label)
    name = "_".join(word[:1].upper() + word[1:] for word in words)
    if not name or not name[0].isalpha():
        name = "X" + name
    return name[:37] + "__c"


def label_of(name: str) -> str:
    """ "Start_Date__c" -> "Start Date"; "Project" stays."""
    base = name.removesuffix("__c").replace("_", " ").strip()
    return " ".join(word[:1].upper() + word[1:] for word in base.split())


def plural(label: str) -> str:
    lower = label.lower()
    if re.search(r"[^aeiou]y$", lower):
        return label[:-1] + "ies"
    if re.search(r"(s|x|z|ch|sh)$", lower):
        return label + "es"
    return label + "s"


def _split_items(text: str) -> list[str]:
    # Keep parenthesised picklist values together while splitting the list.
    protected = re.sub(
        r"\(([^)]*)\)", lambda m: "(" + m.group(1).replace(",", "\u0001") + ")", text
    )
    parts = re.split(r"\s*(?:,|;|\n|\band\b|\balso\b)\s*", protected)
    items = [part.replace("\u0001", ",").strip(" .:-*•\t") for part in parts]
    return [
        item for item in items if item and item.lower() not in {"a", "an", "the", "fields", "field"}
    ]


def parse_field(text: str) -> FieldRequest | str | None:
    """One field phrase -> FieldRequest; a problem string; None to skip (Name)."""
    phrase = re.sub(r"^(?:a|an|the|new|custom)\s+", "", text.strip(), flags=re.I)
    phrase = re.sub(r"\s+(?:custom\s+)?field$", "", phrase, flags=re.I)
    values: tuple[str, ...] = ()
    listed = _PICKLIST_VALUES.search(phrase)
    if listed and re.search(r"\bpicklist|dropdown|values?|options?\b", phrase, re.I):
        raw = listed.group("paren") or listed.group("listed") or ""
        values = tuple(
            v.strip(" '\"")
            for v in re.split(r"\s*(?:,|/|\bor\b|\band\b)\s*", raw)
            if v.strip(" '\"")
        )
        phrase = phrase[: listed.start()].strip()
    reference = None
    target = _LOOKUP_TARGET.search(phrase)
    if target:
        reference = target.group(1)
        phrase = (phrase[: target.start()] + " lookup").strip()
    words = phrase.split()
    if not words:
        return None
    field_type: str | None = None
    name_words = words
    # The type word is the last word ("Budget currency") or first ("picklist Status").
    for index in (len(words) - 1, 0):
        word = words[index].lower().strip(":")
        if word in TYPE_WORDS and len(words) > 1:
            field_type = TYPE_WORDS[word]
            if word not in _NAME_TYPES:
                name_words = words[:index] + words[index + 1 :]
            break
    if field_type is None and len(words) == 1 and words[0].lower() in TYPE_WORDS:
        return f"'{text.strip()}' names a type but not a field; say e.g. 'Budget currency'."
    explicit = next((word for word in words if word.lower().endswith("__c")), None)
    # An explicit API name ("Start_Date__c date") is the name; type words are not.
    name = explicit or " ".join(name_words).strip()
    if not name:
        return None
    if name.lower() in {"name", "record name"}:
        return None  # every custom object already has a Name field
    if field_type == "Lookup" and reference is None:
        # "Account lookup": the field is named after the object it points to.
        reference = name.removesuffix("__c").replace("_", " ").strip().split()[-1]
    label = (
        label_of(name)
        if name.endswith("__c") or "_" in name
        else " ".join(word[:1].upper() + word[1:] for word in name.split())
    )
    inferred = False
    if field_type is None:
        lowered = label.lower()
        field_type = next((kind for pattern, kind in _INFER if pattern.search(lowered)), "Text")
        inferred = True
    defaults = False
    if field_type == "Picklist" and not values:
        key = label.lower().split()[-1]
        if key not in DEFAULT_PICKLISTS:
            return (
                f"Which values should the {label} picklist have? Say for example "
                f"'{label} picklist (Option A, Option B)'."
            )
        values, defaults = DEFAULT_PICKLISTS[key], True
    if field_type == "Lookup" and reference:
        label = label_of(reference) if label.lower() in {"lookup", "reference"} else label
    return FieldRequest(
        label=label[:40],
        api_name=api_name(label if not name.endswith("__c") else name),
        type=field_type,
        picklist_values=values,
        reference_to=reference,
        inferred_type=inferred,
        default_values=defaults,
    )


def parse_fields(text: str) -> tuple[list[FieldRequest], list[str]]:
    text = re.sub(
        r"^\s*(?:the\s+)?(?:following\s+)?(?:custom\s+)?fields?\b\s*:?", "", text, flags=re.I
    )
    fields: list[FieldRequest] = []
    problems: list[str] = []
    seen: set[str] = set()
    for item in _split_items(text):
        parsed = parse_field(item)
        if parsed is None:
            continue
        if isinstance(parsed, str):
            problems.append(parsed)
            continue
        if parsed.api_name.lower() in seen:
            continue
        seen.add(parsed.api_name.lower())
        fields.append(parsed)
    return fields, problems


def metadata_request(raw: str) -> MetadataRequest | None:
    # Spaces collapse; line breaks stay, since a field list may be one per line.
    text = re.sub(r"[ \t]+", " ", raw).strip().rstrip(".!?")
    text = re.sub(r" *\n *", "\n", text)
    lookup = _LOOKUP_FROM_TO.match(text)
    if lookup:
        target = lookup.group("target")
        field = parse_field(f"{target} lookup")
        return MetadataRequest(
            "ADD_FIELDS",
            object_word=lookup.group("source"),
            fields=[field] if isinstance(field, FieldRequest) else [],
        )
    for pattern in (_CREATE_API_NAME, _CREATE_OBJECT):
        match = pattern.match(text)
        if match and not re.search(r"\brecords?\b", text, re.I):
            name = (match.group("name") or "").strip() or None
            fields, problems = parse_fields(match.group("fields") or "")
            return MetadataRequest(
                "CREATE_OBJECT", object_word=name, fields=fields, problems=problems
            )
    add = _ADD_FIELDS.match(text)
    says_field = bool(re.search(r"\bfields?\b", text, re.I))
    if (
        add
        and _METADATA_WORDS.search(add.group("fields"))
        and not re.search(r"\brecords?\b", text, re.I)
        # "Create an Account named Acme with phone 555" is a record, not a field:
        # records are named and carry values; create/make only means fields when
        # the word "field" is there.
        and (says_field or not re.search(r"\b(?:named|called|titled)\b|\d{3,}", text, re.I))
        and (says_field or re.match(r"(?:please\s+)?(?:can you\s+)?(?:add|put)\b", text, re.I))
    ):
        fields_text = add.group("fields")
        if re.fullmatch(
            r"(?:a|an|the)?\s*(?:new\s+)?(?:custom\s+)?fields?", fields_text.strip(), re.I
        ):
            return MetadataRequest(
                "ADD_FIELDS",
                object_word=add.group("object"),
                problems=[
                    "Which field should I add, and of what type? For example: "
                    "'Add a Priority picklist to Project'."
                ],
                uses_context=add.group("object") is None,
            )
        fields, problems = parse_fields(fields_text)
        if not fields and not problems:
            return None
        return MetadataRequest(
            "ADD_FIELDS",
            object_word=add.group("object"),
            fields=fields,
            problems=problems,
            uses_context=add.group("object") is None,
        )
    return None
