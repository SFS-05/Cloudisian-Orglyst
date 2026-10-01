"""Deterministic parsing of Salesforce Hosted MCP read results.

Everything here is trusted code over untrusted data: values are bounded and
redacted, sensitive keys are dropped, and a shape that does not match is
reported as "not parsed" rather than guessed at. In particular an object
*index* (the list of objects in the org) is never mistaken for a field list.
"""

from collections.abc import Iterator

from pydantic import Field, JsonValue

from app.common.models import StrictModel
from app.security.secrets import redact_text, sensitive_key

MAX_FIELDS = 1000
MAX_CHILD_RELATIONSHIPS = 300
MAX_RECORDS = 50
MAX_TEXT = 500

Scalar = str | int | float | bool | None


class FieldInfo(StrictModel):
    api_name: str
    label: str | None = None
    type: str | None = None
    reference_to: tuple[str, ...] = ()
    relationship_name: str | None = None
    custom: bool = False
    required: bool | None = None
    nillable: bool | None = None
    createable: bool | None = None
    updateable: bool | None = None
    filterable: bool | None = None
    sortable: bool | None = None
    length: int | None = None
    # Active picklist values, for validating a requested value before writing.
    picklist_values: tuple[str, ...] = ()


class ChildRelationship(StrictModel):
    child_object: str
    field: str | None = None
    relationship_name: str | None = None


class ObjectSchema(StrictModel):
    api_name: str
    label: str | None = None
    label_plural: str | None = None
    custom: bool = False
    fields: tuple[FieldInfo, ...] = Field(default=(), max_length=MAX_FIELDS)
    child_relationships: tuple[ChildRelationship, ...] = Field(
        default=(), max_length=MAX_CHILD_RELATIONSHIPS
    )

    def field(self, name: str) -> FieldInfo | None:
        lower = name.lower()
        return next((item for item in self.fields if item.api_name.lower() == lower), None)


class ObjectIndexEntry(StrictModel):
    api_name: str
    label: str | None = None
    custom: bool = False


class QueryResult(StrictModel):
    total_size: int | None = None
    done: bool | None = None
    records: tuple[dict[str, Scalar], ...] = Field(default=(), max_length=MAX_RECORDS)


def _text(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return redact_text(value)[:MAX_TEXT]
    return None


def _flag(value: object) -> bool | None:
    return value if isinstance(value, bool) else None


def _length(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _picklist(value: object) -> tuple[str, ...]:
    if not isinstance(value, list):
        return ()
    return tuple(
        redact_text(item["value"])[:255]
        for item in value[:500]
        if isinstance(item, dict)
        and isinstance(item.get("value"), str)
        and item.get("active", True) is not False
    )


def _walk(value: JsonValue, depth: int = 0) -> Iterator[dict[str, JsonValue]]:
    if depth > 6:
        return
    if isinstance(value, dict):
        yield value
        for item in value.values():
            yield from _walk(item, depth + 1)
    elif isinstance(value, list):
        for item in value[:MAX_FIELDS]:
            yield from _walk(item, depth + 1)


def _field_items(candidate: dict[str, JsonValue]) -> list[dict[str, JsonValue]] | None:
    fields = candidate.get("fields")
    if isinstance(fields, list):
        items = [item for item in fields if isinstance(item, dict)]
    elif isinstance(fields, dict):
        # {"Name": {...}} keyed by API name.
        items = [{"name": key, **value} for key, value in fields.items() if isinstance(value, dict)]
    else:
        return None
    # A field has a name AND a data type; an object-index entry does not.
    named = [item for item in items if isinstance(item.get("name"), str)]
    typed = [item for item in named if isinstance(item.get("type"), str)]
    if not named or len(typed) < max(1, len(named) // 2):
        return None
    return named


def parse_object_schema(payload: JsonValue, requested: str) -> ObjectSchema | None:
    """The describe of `requested`, or None when the payload does not contain one."""
    wanted = requested.lower()
    best: tuple[dict[str, JsonValue], list[dict[str, JsonValue]]] | None = None
    for candidate in _walk(payload):
        items = _field_items(candidate)
        if items is None:
            continue
        name = candidate.get("name") or candidate.get("apiName") or candidate.get("objectName")
        if isinstance(name, str) and name.lower() == wanted:
            best = (candidate, items)
            break
        if best is None and not isinstance(name, str):
            best = (candidate, items)
    if best is None:
        return None
    describe, items = best
    fields: list[FieldInfo] = []
    for item in items[:MAX_FIELDS]:
        api_name = item.get("name")
        # A field *name* is schema metadata, never personal data: keep every
        # field so counts match Salesforce. Record *values* of personal-data
        # fields (email, phone...) are still withheld by _flatten.
        if not isinstance(api_name, str):
            continue
        reference = item.get("referenceTo")
        fields.append(
            FieldInfo(
                api_name=redact_text(api_name)[:120],
                label=_text(item.get("label")),
                type=_text(item.get("type")),
                reference_to=tuple(
                    redact_text(value)[:120]
                    for value in (reference if isinstance(reference, list) else [])
                    if isinstance(value, str)
                )[:20],
                relationship_name=_text(item.get("relationshipName")),
                # The Hosted MCP describe omits "custom"; the __c suffix is definitive.
                custom=item.get("custom") is True or api_name.endswith("__c"),
                required=_flag(item.get("required")),
                nillable=_flag(item.get("nillable")),
                createable=_flag(item.get("createable")),
                updateable=_flag(item.get("updateable")),
                filterable=_flag(item.get("filterable")),
                sortable=_flag(item.get("sortable")),
                length=_length(item.get("length")),
                picklist_values=_picklist(item.get("picklistValues")),
            )
        )
    children: list[ChildRelationship] = []
    relationships = describe.get("childRelationships")
    for entry in relationships if isinstance(relationships, list) else []:
        if not isinstance(entry, dict):
            continue
        # Hosted MCP uses "childObject"; the REST describe uses "childSObject".
        child = entry.get("childObject") or entry.get("childSObject")
        if isinstance(child, str):
            children.append(
                ChildRelationship(
                    child_object=redact_text(child)[:120],
                    field=_text(entry.get("field")),
                    relationship_name=_text(entry.get("relationshipName")),
                )
            )
        if len(children) >= MAX_CHILD_RELATIONSHIPS:
            break
    name = describe.get("name")
    return ObjectSchema(
        api_name=redact_text(name)[:120] if isinstance(name, str) else requested,
        label=_text(describe.get("label")),
        label_plural=_text(describe.get("labelPlural")),
        custom=describe.get("custom") is True or (isinstance(name, str) and name.endswith("__c")),
        fields=tuple(fields),
        child_relationships=tuple(children),
    )


def parse_object_index(payload: JsonValue) -> tuple[ObjectIndexEntry, ...]:
    """The org's object list, as returned by getObjectSchema without an object."""
    for candidate in _walk(payload):
        objects = candidate.get("objects") or candidate.get("sobjects")
        if not isinstance(objects, list):
            continue
        entries = [
            ObjectIndexEntry(
                api_name=redact_text(str(item["name"]))[:120],
                label=_text(item.get("label")),
                custom=item.get("custom") is True,
            )
            for item in objects
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        ]
        if entries:
            return tuple(entries[:MAX_FIELDS])
    return ()


def _flatten(record: dict[str, JsonValue], prefix: str = "") -> dict[str, Scalar]:
    flat: dict[str, Scalar] = {}
    for key, value in list(record.items())[:80]:
        if key == "attributes" or sensitive_key(key):
            continue
        name = f"{prefix}{key}"
        if isinstance(value, dict):
            if "records" in value:
                continue  # child subqueries are never requested; do not guess
            flat.update(_flatten(value, name + "."))
        elif isinstance(value, str):
            flat[name] = redact_text(value)[:MAX_TEXT]
        elif isinstance(value, bool | int | float) or value is None:
            flat[name] = value
    return flat


def _record_type(record: dict[str, JsonValue]) -> str | None:
    attributes = record.get("attributes")
    if isinstance(attributes, dict) and isinstance(attributes.get("type"), str):
        return str(attributes["type"])
    return None


def parse_query(payload: JsonValue) -> QueryResult | None:
    """A SOQL response: records (flattened scalars) and totalSize."""
    for candidate in _walk(payload):
        records = candidate.get("records")
        if not isinstance(records, list):
            continue
        total = candidate.get("totalSize")
        done = candidate.get("done")
        return QueryResult(
            total_size=total if isinstance(total, int) and not isinstance(total, bool) else None,
            done=done if isinstance(done, bool) else None,
            records=tuple(
                {**_flatten(item), "__type": _record_type(item)}
                for item in records[:MAX_RECORDS]
                if isinstance(item, dict)
            ),
        )
    return None


def parse_search(payload: JsonValue) -> QueryResult | None:
    """A SOSL response: records across objects, each tagged with its type."""
    for candidate in _walk(payload):
        records = candidate.get("searchRecords")
        if records is None:
            records = candidate.get("records")
        if not isinstance(records, list):
            continue
        return QueryResult(
            total_size=len(records),
            done=True,
            records=tuple(
                {**_flatten(item), "__type": _record_type(item)}
                for item in records[:MAX_RECORDS]
                if isinstance(item, dict)
            ),
        )
    return None
