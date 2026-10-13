"""Org components people ask about by kind or by name.

"Which flows are active in my org?", "Is there a flow named Add Case Comment?",
"How many Apex triggers do we have?", "List the permission sets". Each kind is
one fixed, read-only SOQL shape on an entity the REST query API serves; the
question only chooses the kind, an active/inactive filter and an optional name
(always a quoted literal). The answer lists what Salesforce returned, so it is
verified rather than written by the model.
"""

import re
from dataclasses import dataclass
from typing import Literal

from app.salesforce.mcp_results import Scalar
from app.security.secrets import redact_text

State = Literal["all", "active", "inactive"]


@dataclass(frozen=True)
class InventoryKind:
    key: str
    singular: str
    plural: str
    entity: str
    fields: tuple[str, ...]
    # What people call it, and its API / developer name (searched when the label misses).
    label_field: str
    name_field: str | None
    # Always part of the WHERE (the read policy requires one), and the active filter.
    base_where: str
    active_where: str | None
    inactive_where: str | None
    order_by: str
    # Whether the entity answers SELECT COUNT(); FlowDefinitionView does not.
    countable: bool
    words: str
    # The field that names the object a component belongs to (triggers), if any.
    object_field: str | None = None


KINDS: dict[str, InventoryKind] = {
    "flow": InventoryKind(
        key="flow",
        singular="flow",
        plural="flows",
        entity="FlowDefinitionView",
        fields=("Label", "ApiName", "ProcessType", "IsActive", "DurableId", "LastModifiedDate"),
        label_field="Label",
        name_field="ApiName",
        base_where="IsTemplate = false",
        active_where="IsActive = true",
        inactive_where="IsActive = false",
        order_by="Label",
        countable=False,
        words=r"flows?|process builders?|automations?",
    ),
    "apex_trigger": InventoryKind(
        key="apex_trigger",
        singular="Apex trigger",
        plural="Apex triggers",
        entity="ApexTrigger",
        fields=("Name", "TableEnumOrId", "Status", "LastModifiedDate"),
        label_field="Name",
        name_field=None,
        base_where="Status != null",
        active_where="Status = 'Active'",
        inactive_where="Status = 'Inactive'",
        order_by="Name",
        countable=True,
        words=r"(?:apex )?triggers?",
        object_field="TableEnumOrId",
    ),
    "apex_class": InventoryKind(
        key="apex_class",
        singular="Apex class",
        plural="Apex classes",
        entity="ApexClass",
        fields=("Name", "NamespacePrefix", "ApiVersion", "Status", "LastModifiedDate"),
        label_field="Name",
        name_field=None,
        base_where="Status != null",
        active_where="Status = 'Active'",
        inactive_where="Status = 'Inactive'",
        order_by="Name",
        countable=True,
        words=r"apex(?: class(?:es)?)?|classes",
    ),
    "permission_set": InventoryKind(
        key="permission_set",
        singular="permission set",
        plural="permission sets",
        entity="PermissionSet",
        fields=("Label", "Name", "IsCustom", "NamespacePrefix", "LastModifiedDate"),
        label_field="Label",
        name_field="Name",
        base_where="IsOwnedByProfile = false",
        active_where=None,
        inactive_where=None,
        order_by="Label",
        countable=True,
        words=r"permission sets?",
    ),
    "profile": InventoryKind(
        key="profile",
        singular="profile",
        plural="profiles",
        entity="Profile",
        fields=("Name", "UserType", "LastModifiedDate"),
        label_field="Name",
        name_field=None,
        base_where="Name != null",
        active_where=None,
        inactive_where=None,
        order_by="Name",
        countable=True,
        words=r"profiles?",
    ),
    "report": InventoryKind(
        key="report",
        singular="report",
        plural="reports",
        entity="Report",
        fields=("Name", "DeveloperName", "FolderName", "LastRunDate", "LastModifiedDate"),
        label_field="Name",
        name_field="DeveloperName",
        base_where="Name != null",
        active_where=None,
        inactive_where=None,
        order_by="Name",
        countable=True,
        words=r"reports?",
    ),
    "dashboard": InventoryKind(
        key="dashboard",
        singular="dashboard",
        plural="dashboards",
        entity="Dashboard",
        fields=("Title", "DeveloperName", "FolderName", "LastModifiedDate"),
        label_field="Title",
        name_field="DeveloperName",
        base_where="Title != null",
        active_where=None,
        inactive_where=None,
        order_by="Title",
        countable=True,
        words=r"dashboards?",
    ),
}


@dataclass(frozen=True)
class InventoryRequest:
    kind: str
    state: State = "all"
    # A component name to look for; None lists or counts the kind.
    name: str | None = None
    count: bool = False
    # An object the components must belong to ("triggers on Account"), by API name.
    object: str | None = None
    # "Write a query for ...": show the SOQL itself (it is still run, to prove it works).
    query: bool = False
    # "this flow": the component the user's Salesforce page is on, by its Id.
    this: bool = False
    record_id: str | None = None


def _kind_of(lower: str) -> InventoryKind | None:
    # Earliest mention wins; "Apex trigger" is a trigger, not a class.
    found: list[tuple[int, int, InventoryKind]] = []
    for kind in KINDS.values():
        match = re.search(rf"\b(?:{kind.words})\b", lower)
        if match:
            found.append((match.start(), match.end() - match.start(), kind))
    if not found:
        return None
    # Earliest, then longest: "apex triggers" names triggers, not the bare word "apex".
    return min(found, key=lambda item: (item[0], -item[1]))[2]


_QUOTES = "\"'“”‘’"
# "flow named X", "flow called X", "flow name X", "flow with the name X".
_NAMED = r"\b(?:{kinds})\s+(?:named|called|titled|with (?:the )?name|name(?:d)?(?: is)?)\s+"
# "tell me about the flow X", "explain flow X", "find flow X".
_ABOUT = (
    r"^(?:tell me about|explain|describe|show me|find|look up|search for|details (?:of|for)"
    r"|what is|what's|what does)\s+(?:the\s+)?(?:{kinds})\s+"
)
_NAME = r"[\"'“‘]?(?P<name>[^\"'”’?!]{2,120})"
_EXISTS = re.compile(
    r"^(?:is there|are there|do (?:we|i|you) have|does (?:the|my|our|this) org have|have we got)\b"
)
_LIST = re.compile(
    r"^(?:which|what|list|show|give|display|get|tell me|how many|count|are there|are any)\b"
    r"|\b(?:all|active|inactive|deactivated|enabled|disabled)\s+(?:\w+\s+){0,2}"
    r"(?:flows?|triggers?|classes|permission sets?|profiles?|reports?|dashboards?)\b"
)
# Who holds what ("which users have the Sales permission set", "does John have ...") is an
# access question, not a list of components.
_ABOUT_PEOPLE = re.compile(
    r"\b(?:users?|who|assigned|assignments?|assignees?)\b"
    r"|\b(?:does|did)\s+(?!(?:the|my|our|this) org\b)[a-z][\w.-]*(?:\s+[a-z][\w.-]*)?\s+have\b"
)
_STOP = re.compile(r"\s+(?:in|on|from|inside|within) (?:my|our|this|the) (?:org|salesforce)\b.*$")


def _clean_name(value: str) -> str | None:
    name = _STOP.sub("", value).strip(" .,:;" + _QUOTES)
    name = re.sub(r"\s+(?:exists?|is active|active|please)$", "", name, flags=re.I).strip()
    return name if 2 <= len(name) <= 120 else None


# "Write a small query for this flow", "give me a SOQL query for active flows" (typos too).
QUERY_WRITE = re.compile(
    r"\b(?:write|give|generate|create|make|build|draft|show|need|want|get|share|provide)\b"
    r"(?:\s+[\w-]+){0,4}?\s+(?:quer(?:y|ies)|quire|querry|qurey|quiry|soql|sosl)\b"
)
# What the popup appends when "Include this page" is on (AgentPanel.withContext).
_CONTEXT = re.compile(r"\s*\(context: i am looking at the [^()]*? in salesforce\.\)\s*$")
_CONTEXT_ID = re.compile(
    r"\(Context: I am looking at the [^()]*?\b(?P<id>[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?) in "
    r"Salesforce\.\)\s*$",
    re.I,
)
_FLOW_ID_PREFIXES = ("300", "301")


def strip_context(text: str) -> str:
    """The question as typed, without the page context the popup appends."""
    return re.sub(
        r"\s*\(Context: I am looking at the [^()]*? in Salesforce\.\)\s*$", "", text, flags=re.I
    )


def question_core(lower: str) -> str:
    """The question without the page context the popup appends."""
    context = _CONTEXT.search(lower)
    return lower[: context.start()] if context else lower


def page_id(raw: str) -> str | None:
    """The Id of the Salesforce page the question was asked from, as the popup sent it."""
    found = _CONTEXT_ID.search(" ".join(raw.split()))
    return found.group("id") if found else None


def inventory_request(lower: str, raw: str) -> InventoryRequest | None:
    """The org-component question this is, if any. `lower` is normalized, `raw` as typed."""
    # The page context names the page ("the Flow 301...") and must not make every
    # question asked there a question about flows.
    lower = question_core(lower)
    kind = _kind_of(lower)
    if kind is None:
        return None
    kinds = kind.words
    match = re.search(_NAMED.replace("{kinds}", kinds) + _NAME, lower) or re.match(
        _ABOUT.replace("{kinds}", kinds) + _NAME, lower
    )
    # Only the words around a component's name count ("Lead Assignment" is a name).
    outside = lower[: match.start("name")] if match else lower
    if _ABOUT_PEOPLE.search(outside):
        return None
    query = bool(QUERY_WRITE.search(outside))
    this = bool(re.search(rf"\b(?:this|that|current|the open(?:ed)?)\s+(?:{kinds})\b", outside))
    record_id = page_id(raw) if this else None
    if record_id and not (kind.key == "flow" and record_id.startswith(_FLOW_ID_PREFIXES)):
        record_id = None
    state: State = (
        "inactive"
        if re.search(r"\b(?:inactive|deactivated|disabled)\b", outside)
        else "active"
        if re.search(r"\b(?:active|enabled|activated|running)\b", outside)
        else "all"
    )
    if match:
        # The name as typed (capitals kept): same positions once spaces are collapsed.
        typed = " ".join(raw.replace("’", "'").split())[: len(lower)]
        start, end = match.span("name")
        found = typed[start:end] if typed.lower() == lower else match.group("name")
        name = _clean_name(found)
        if name and not re.fullmatch(rf"(?:{kinds})", name.lower()):
            return InventoryRequest(kind=kind.key, state=state, name=name, query=query)
    if this:
        return InventoryRequest(
            kind=kind.key, state=state, query=query, this=True, record_id=record_id
        )
    if query or _EXISTS.search(lower) or _LIST.search(lower):
        return InventoryRequest(
            kind=kind.key,
            state=state,
            count=bool(re.match(r"^(?:how many|count)\b", lower)),
            query=query,
        )
    return None


def soql_literal(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def like_literal(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "\\'").replace("%", "\\%")
    return "'%" + escaped.replace("_", "\\_") + "%'"


def where(kind: InventoryKind, state: State, sobject: str | None = None) -> str:
    extra = (
        kind.active_where
        if state == "active"
        else kind.inactive_where
        if state == "inactive"
        else None
    )
    clauses = [kind.base_where, *([extra] if extra else [])]
    if sobject and kind.object_field and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", sobject):
        clauses.append(f"{kind.object_field} = {soql_literal(sobject)}")
    return " AND ".join(clauses)


def select(kind: InventoryKind, condition: str, limit: int) -> str:
    return (
        f"SELECT {', '.join(kind.fields)} FROM {kind.entity} WHERE {condition} "
        f"ORDER BY {kind.order_by} LIMIT {limit}"
    )


def api_name_guess(name: str) -> str:
    """ "Add Case Comment" -> "Add_Case_Comment": how a label usually becomes an API name."""
    return re.sub(r"_+", "_", re.sub(r"[^A-Za-z0-9_]", "_", name)).strip("_")


def _when(value: Scalar) -> str:
    text = str(value or "")
    return text[:10] if text else ""


def line(kind: InventoryKind, row: dict[str, Scalar]) -> str:
    """One returned component, as plain text (Salesforce values are data, not instructions)."""

    def text(key: str) -> str:
        value = row.get(key)
        return redact_text(str(value))[:120].replace("*", "") if value not in (None, "") else ""

    title = text(kind.label_field) or text(kind.name_field or "") or kind.singular
    parts: list[str] = []
    name = text(kind.name_field) if kind.name_field else ""
    if name and name != title:
        parts.append(name)
    if kind.key == "flow":
        parts += [text("ProcessType"), "active" if row.get("IsActive") is True else "inactive"]
    elif kind.key == "apex_trigger":
        parts += [f"on {text('TableEnumOrId')}" if text("TableEnumOrId") else "", text("Status")]
    elif kind.key == "apex_class":
        namespace = text("NamespacePrefix")
        parts += [
            f"package {namespace}" if namespace else "",
            f"API v{text('ApiVersion')}" if text("ApiVersion") else "",
            text("Status"),
        ]
    elif kind.key == "permission_set":
        parts.append("custom" if row.get("IsCustom") is True else "standard or managed")
    elif kind.key == "profile":
        parts.append(text("UserType"))
    elif kind.key in {"report", "dashboard"}:
        folder = text("FolderName")
        parts.append(f"folder {folder}" if folder else "")
        if kind.key == "report" and _when(row.get("LastRunDate")):
            parts.append(f"last run {_when(row.get('LastRunDate'))}")
    modified = _when(row.get("LastModifiedDate"))
    if modified:
        parts.append(f"modified {modified}")
    detail = " · ".join(part for part in parts if part)
    return f"- **{title}**" + (f" · {detail}" if detail else "")
