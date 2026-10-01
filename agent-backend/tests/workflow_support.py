"""TEST ONLY: a Salesforce-shaped MCP server for deterministic workflow tests.

Answers getObjectSchema / soqlQuery / find from small synthetic fixtures, so the
real executor, read-only policy, adapter parsing and evidence path are exercised.
Nothing here is used by the application.
"""

import copy
import json
import re

import httpx
from mcp.types import Tool, ToolAnnotations

from tests.mcp_support import MockMCPServer

ACCOUNTS = [
    {"Id": "001000000000001AAA", "Name": "Acme", "Type": "Customer", "Industry": "Energy"},
    {
        "Id": "001000000000002AAA",
        "Name": "Burlington Textiles",
        "Type": "Prospect",
        "Industry": "Apparel",
    },
    {
        "Id": "001000000000003AAA",
        "Name": "Edge Communications",
        "Type": "Customer",
        "Industry": "Electronics",
    },
]
CONTACTS = [
    {
        "Id": "003000000000001AAA",
        "Name": "Rose Gonzalez",
        "Title": "SVP, Procurement",
        "AccountId": "001000000000001AAA",
    },
    {
        "Id": "003000000000002AAA",
        "Name": "Sean Forbes",
        "Title": "CFO",
        "AccountId": "001000000000001AAA",
    },
    {
        "Id": "003000000000003AAA",
        "Name": "Jack Rogers",
        "Title": "VP Facilities",
        "AccountId": "001000000000002AAA",
    },
]
OPPORTUNITIES = [
    {
        "Id": "006000000000001AAA",
        "Name": "Acme - 200 Widgets",
        "StageName": "Prospecting",
        "Amount": 20000,
        "IsClosed": False,
    },
    {
        "Id": "006000000000002AAA",
        "Name": "Edge Emergency Generator",
        "StageName": "Closed Won",
        "Amount": 75000,
        "IsClosed": True,
    },
]


def field(name, label, kind, **extra):
    # The live Hosted MCP describe shape (captured 2026-09-24).
    return {
        "name": name,
        "label": label,
        "type": kind,
        "length": 255,
        "required": False,
        "picklistValues": [],
        "referenceTo": [],
        **extra,
    }


DESCRIBES = {
    "Account": {
        "name": "Account",
        "label": "Account",
        "custom": False,
        "fields": [
            field("Id", "Account ID", "id"),
            field("Name", "Account Name", "string", required=True),
            field("Type", "Account Type", "picklist"),
            field(
                "Industry",
                "Industry",
                "picklist",
                picklistValues=[
                    {"value": value, "active": True}
                    for value in ("Apparel", "Electronics", "Energy")
                ],
            ),
            field("AnnualRevenue", "Annual Revenue", "currency"),
            field("Phone", "Account Phone", "phone"),
            field(
                "ParentId",
                "Parent Account ID",
                "reference",
                referenceTo=["Account"],
                relationshipName="Parent",
            ),
            field(
                "OwnerId", "Owner ID", "reference", referenceTo=["User"], relationshipName="Owner"
            ),
            field("CreatedDate", "Created Date", "datetime"),
            field("Customer_Tier__c", "Customer Tier", "picklist"),
        ],
        "childRelationships": [
            {"childObject": "Contact", "field": "AccountId", "relationshipName": "Contacts"},
            {
                "childObject": "Opportunity",
                "field": "AccountId",
                "relationshipName": "Opportunities",
            },
        ],
    },
    "Contact": {
        "name": "Contact",
        "label": "Contact",
        "custom": False,
        "fields": [
            field("Id", "Contact ID", "id"),
            field("Name", "Full Name", "string"),
            field("Title", "Title", "string"),
            field(
                "AccountId",
                "Account ID",
                "reference",
                referenceTo=["Account"],
                relationshipName="Account",
            ),
            field("CreatedDate", "Created Date", "datetime"),
        ],
        "childRelationships": [],
    },
    "Opportunity": {
        "name": "Opportunity",
        "label": "Opportunity",
        "custom": False,
        "fields": [
            field("Id", "Opportunity ID", "id"),
            field("Name", "Name", "string"),
            field(
                "StageName",
                "Stage",
                "picklist",
                required=True,
                picklistValues=[
                    {"value": "Prospecting", "active": True},
                    {"value": "Closed Won", "active": True},
                ],
            ),
            field("Amount", "Amount", "currency"),
            field("IsClosed", "Closed", "boolean"),
            field("CreatedDate", "Created Date", "datetime"),
        ],
        "childRelationships": [],
    },
}
INDEX = {
    "details": [],
    "index": {
        "objectCount": 4,
        "objects": [
            {"name": "Account", "label": "Account", "custom": False},
            {"name": "Contact", "label": "Contact", "custom": False},
            {"name": "Lead", "label": "Lead", "custom": False},
            {"name": "Opportunity", "label": "Opportunity", "custom": False},
        ],
    },
}


def salesforce_tools() -> list[Tool]:
    read = ToolAnnotations(readOnlyHint=True, destructiveHint=False)
    return [
        Tool(
            name="getObjectSchema",
            annotations=read,
            inputSchema={
                "type": "object",
                "properties": {"objects": {"type": "string"}},
                "additionalProperties": False,
            },
        ),
        Tool(
            name="soqlQuery",
            annotations=read,
            inputSchema={
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"],
                "additionalProperties": False,
            },
        ),
        Tool(
            name="find",
            annotations=read,
            inputSchema={
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"],
                "additionalProperties": False,
            },
        ),
        Tool(
            name="deleteSobjectRecord",
            inputSchema={"type": "object"},
            annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True),
        ),
    ]


def _records(kind, rows):
    return [{"attributes": {"type": kind}, **row} for row in rows]


class SalesforceLikeServer(MockMCPServer):
    """In-memory org: reads, SOSL, and (when offered) create/update/delete."""

    def __init__(self, *, writes: bool = False) -> None:
        super().__init__()
        # Write mode replaces the schemaless delete stub with the live contracts.
        self.tools = (
            [t for t in salesforce_tools() if t.name != "deleteSobjectRecord"] + write_tools()
            if writes
            else salesforce_tools()
        )
        self.tables = {
            "Account": copy.deepcopy(ACCOUNTS),
            "Contact": copy.deepcopy(CONTACTS),
            "Opportunity": copy.deepcopy(OPPORTUNITIES),
        }
        self.queries: list[str] = []
        self.searches: list[str] = []
        self.writes: list[tuple[str, dict]] = []
        self.index_only = False
        self.write_error: str | None = None
        self._next = 900
        # Per instance, so a test can add a custom object and see it appear.
        self.describes = copy.deepcopy(DESCRIBES)
        self.index = copy.deepcopy(INDEX)

    def result_for(self, name: str, arguments: dict) -> dict:
        if name == "getObjectSchema":
            target = arguments.get("objects")
            if not target or self.index_only:
                return self.index
            describe = self.describes.get(target)
            return {"details": [describe] if describe else [], "index": self.index["index"]}
        if name == "find":
            search = arguments["q"]
            self.searches.append(search)
            term = re.search(r"\{(.+?)\}", search).group(1).replace("\\", "").lower()
            hits = _records(
                "Account", [a for a in self.tables["Account"] if term in a["Name"].lower()]
            )
            hits += _records(
                "Contact", [c for c in self.tables["Contact"] if term in c["Name"].lower()]
            )
            return {"searchRecords": hits}
        if name in {"createSobjectRecord", "updateSobjectRecord", "deleteSobjectRecord"}:
            return self._write(name, arguments)
        query = arguments["q"]
        self.queries.append(query)
        source = re.search(r"\bFROM\s+(\w+)", query).group(1)
        rows = self.tables.setdefault(source, [])
        if "IsClosed = false" in query:
            rows = [row for row in rows if not row.get("IsClosed")]
        # Equality conditions: Id = '...', Name = '...', Phone = '...'
        for field, value in re.findall(r"\b(\w+) = '((?:\\.|[^'\\])*)'", query):
            rows = [row for row in rows if str(row.get(field)) == value.replace("'", "'")]
        like = re.search(r"Name LIKE '%((?:\\.|[^'\\])*)%'", query)
        if like:
            needle = like.group(1).replace("\\", "").lower()
            rows = [row for row in rows if needle in row["Name"].lower()]
        within = re.search(r"AccountId IN \(([^)]*)\)", query)
        if within:
            ids = set(re.findall(r"'([A-Za-z0-9]+)'", within.group(1)))
            rows = [row for row in rows if row.get("AccountId") in ids]
        if "COUNT(Id)" in query:
            return {
                "totalSize": 1,
                "done": True,
                "records": [{"attributes": {"type": "AggregateResult"}, "total": len(rows)}],
            }
        limit = int(re.search(r"LIMIT (\d+)\s*$", query).group(1))
        rows = sorted(rows, key=lambda row: row["Name"])[:limit]
        return {"totalSize": len(rows), "done": True, "records": _records(source, rows)}

    def _write(self, name: str, arguments: dict) -> dict:
        self.writes.append((name, arguments))
        if self.write_error:
            return {"__error__": self.write_error}
        table = self.tables[arguments["sobject-name"]]
        if name == "createSobjectRecord":
            self._next += 1
            record_id = f"001000000000{self._next}AAA"
            table.append({"Id": record_id, **arguments["body"]})
            return {"id": record_id, "success": True, "errors": []}
        row = next((r for r in table if r["Id"] == arguments["id"]), None)
        if row is None:
            return {
                "__error__": '[{"errorCode":"ENTITY_IS_DELETED","message":"entity is deleted"}]'
            }
        if name == "updateSobjectRecord":
            row.update(arguments["body"])
            return {"success": True}
        table.remove(row)
        return {"success": True}

    def handle(self, request):
        if request.method == "POST":
            body = json.loads(request.content)
            if body.get("method") == "tools/call":
                self.methods.append("tools/call")
                params = body["params"]
                self.calls.append(params)
                payload = self.result_for(params["name"], params.get("arguments") or {})
                error = payload.pop("__error__", None) if isinstance(payload, dict) else None
                return httpx.Response(
                    200,
                    json={
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "content": [{"type": "text", "text": error or json.dumps(payload)}],
                            "isError": error is not None,
                        },
                    },
                )
        return super().handle(request)


def write_tools() -> list[Tool]:
    """The live write contracts (tests/fixtures/salesforce_mcp_contracts.json)."""
    write = ToolAnnotations(readOnlyHint=False, destructiveHint=False)
    return [
        Tool(
            name="createSobjectRecord",
            annotations=write,
            inputSchema={
                "type": "object",
                "properties": {"sobject-name": {"type": "string"}, "body": {"type": "object"}},
                "required": ["sobject-name", "body"],
            },
        ),
        Tool(
            name="updateSobjectRecord",
            annotations=write,
            inputSchema={
                "type": "object",
                "properties": {
                    "sobject-name": {"type": "string"},
                    "id": {"type": "string"},
                    "body": {"type": "object"},
                },
                "required": ["sobject-name", "id", "body"],
            },
        ),
        Tool(
            name="deleteSobjectRecord",
            annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True),
            inputSchema={
                "type": "object",
                "properties": {"sobject-name": {"type": "string"}, "id": {"type": "string"}},
                "required": ["sobject-name", "id"],
            },
        ),
    ]


HEADLESS_URL = "https://api.salesforce.com/platform/mcp/v1/platform/headless-360"
GUIDANCE_RECIPE = "platform-custom-object-generate"


def headless_tools() -> list[Tool]:
    """headless-360 as captured live: discover/describe, two generic proxies, a widget."""
    read = ToolAnnotations(readOnlyHint=True, destructiveHint=False)
    proxy = {
        "type": "object",
        "properties": {
            "url": {"type": "string"},
            "method": {"type": "string"},
            "headers": {"type": "object"},
            "body": {"type": "object"},
            "queryParams": {"type": "object"},
        },
        "required": ["url", "method"],
    }
    return [
        Tool(
            name="discover",
            annotations=read,
            inputSchema={
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "limit": {"type": "integer"},
                    "domain": {"type": "string"},
                    "resultType": {"type": "string"},
                },
                "required": ["query"],
            },
        ),
        Tool(
            name="describe",
            annotations=read,
            inputSchema={
                "type": "object",
                "properties": {"id": {"type": "string"}},
                "required": ["id"],
            },
        ),
        Tool(name="dispatch_readonly", annotations=read, inputSchema=proxy),
        Tool(
            name="dispatch",
            annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True),
            inputSchema=proxy,
        ),
        Tool(
            name="display_widget",
            annotations=read,
            inputSchema={"type": "object", "properties": {"widget": {"type": "string"}}},
        ),
    ]


_DESCRIBE_TYPES = {
    "Currency": "currency",
    "Number": "double",
    "Percent": "percent",
    "Date": "date",
    "DateTime": "datetime",
    "Checkbox": "boolean",
    "Picklist": "picklist",
    "Lookup": "reference",
    "Text": "string",
    "LongTextArea": "textarea",
    "Email": "email",
    "Phone": "phone",
    "Url": "url",
}


class HeadlessLikeServer:
    """headless-360: recipes (id -> steps; [] = guidance only, as live) and, with
    tooling=True, dispatch against an in-memory Tooling/REST API using the live
    envelopes: {status_code, body} on success; on failure an error whose body is
    Salesforce's JSON as a string."""

    def __init__(
        self,
        recipes: dict[str, list[dict]] | None = None,
        *,
        tooling: bool = False,
        object_createable: bool = False,
        data: "SalesforceLikeServer | None" = None,
        existing: dict[str, list[str]] | None = None,
    ) -> None:
        self.recipes = {GUIDANCE_RECIPE: []} if recipes is None else recipes
        self.tools = headless_tools()
        self.calls: list[dict] = []
        self.tooling, self.object_createable, self.data = tooling, object_createable, data
        self.objects: dict[str, str] = {}  # api -> CustomObject Id
        self.fields: dict[str, dict] = {}  # CustomField Id -> details
        self.records: dict[str, list[dict]] = {
            "PermissionSet": [],
            "PermissionSetAssignment": [],
            "ObjectPermissions": [],
            "FieldPermissions": [],
        }
        self.dispatches: list[tuple[str, str]] = []
        self.fail_field: str | None = None
        self._seq = 100
        for api, names in (existing or {}).items():
            self._add_object(api, api.removesuffix("__c").replace("_", " "))
            for name in names:
                self._add_field(api, name, "Text", name.removesuffix("__c"), None, visible=True)

    # --- in-memory org ------------------------------------------------------------

    def _id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}{self._seq:012d}AAA"

    def _add_object(self, api: str, label: str) -> str:
        object_id = self._id("01I")
        self.objects[api] = object_id
        if self.data is not None:
            self.data.index["index"]["objects"].append(
                {"name": api, "label": label, "custom": True}
            )
            self.data.describes[api] = {
                "name": api,
                "label": label,
                "custom": True,
                "fields": [
                    field("Id", f"{label} ID", "id"),
                    field("Name", f"{label} Name", "string"),
                ],
                "childRelationships": [],
            }
            self.data.tables.setdefault(api, [])
        return object_id

    def _add_field(self, obj, name, kind, label, reference, *, visible=False, values=()):
        field_id = self._id("00N")
        table = self.objects.get(obj, obj)
        self.fields[field_id] = {
            "object": obj,
            "table": table,
            "api": name,
            "type": kind,
            "label": label,
            "referenceTo": reference,
            "values": list(values),
        }
        if visible:
            self._show(obj, name)
        return field_id

    def _show(self, obj: str, name: str) -> None:
        """Field-level security granted: the field appears in the user's describe."""
        details = next(f for f in self.fields.values() if f["object"] == obj and f["api"] == name)
        if self.data is None or obj not in self.data.describes:
            return
        extra = {}
        if details["type"] == "Picklist":
            extra["picklistValues"] = [{"value": v, "active": True} for v in details["values"]]
        if details["referenceTo"]:
            extra["referenceTo"] = [details["referenceTo"]]
        self.data.describes[obj]["fields"].append(
            field(name, details["label"], _DESCRIBE_TYPES[details["type"]], **extra)
        )

    def _query(self, q: str) -> list[dict]:
        match = re.search(r"FROM (\w+) WHERE (.+)$", q)
        assert match, q
        source, where = match.groups()
        values = dict(re.findall(r"(\w+) = '([^']*)'", where))
        if source == "CustomObject":
            name = values["DeveloperName"] + "__c"
            if name not in self.objects:
                return []
            return [
                {
                    "Id": self.objects[name],
                    "DeveloperName": values["DeveloperName"],
                    "NamespacePrefix": None,
                }
            ]
        if source == "CustomField":
            rows = [
                {
                    "Id": fid,
                    "DeveloperName": f["api"].removesuffix("__c"),
                    "TableEnumOrId": f["table"],
                    **(
                        {
                            "Metadata": {
                                "type": f["type"],
                                "label": f["label"],
                                "referenceTo": f["referenceTo"],
                            }
                        }
                        if "Id" in values
                        else {}
                    ),
                }
                for fid, f in self.fields.items()
                if ("Id" in values and fid == values["Id"])
                or ("TableEnumOrId" in values and f["table"] == values["TableEnumOrId"])
            ]
            return rows
        rows = self.records[source]
        return [
            r
            for r in rows
            if all(str(r.get(k)) == v for k, v in values.items() if k != "Name")
            and ("Name" not in values or r.get("Name") == values["Name"])
        ]

    def _dispatch(self, name: str, arguments: dict) -> dict:
        method, url = arguments["method"], arguments["url"]
        self.dispatches.append((method, url))
        assert re.fullmatch(r"/services/data/v\d+\.0/[\w/]+", url), url
        path = url.split("/", 4)[4]

        def ok(body):
            return {"status_code": 200, "body": body}

        def error(status, body):
            return {
                "__error__": json.dumps(
                    {
                        "error_code": "API_ERROR",
                        "message": f"API call failed with status {status}",
                        "status_code": status,
                        "body": json.dumps(body),
                    }
                )
            }

        if name == "dispatch_readonly":
            assert method == "GET"
        if path == "tooling/sobjects/CustomObject/describe":
            return ok({"createable": self.object_createable, "fields": []})
        if path == "tooling/sobjects/CustomField/describe":
            return ok({"createable": True, "fields": []})
        if path in {"tooling/query", "query"}:
            rows = self._query(arguments["queryParams"]["q"])
            return ok({"totalSize": len(rows), "done": True, "records": rows})
        assert name == "dispatch" and method == "POST", (name, method, url)
        body = arguments["body"]
        if path == "tooling/sobjects/CustomObject":
            if not self.object_createable:
                return error(
                    400,
                    [
                        {
                            "errorCode": "INVALID_FIELD",
                            "message": "No such column 'FullName' on sobject of type CustomObject",
                        }
                    ],
                )
            new_id = self._add_object(body["FullName"], body["Metadata"]["label"])
            return ok({"id": new_id, "success": True, "errors": []})
        if path == "tooling/sobjects/CustomField":
            obj, name = body["FullName"].split(".")
            if name == self.fail_field:
                return error(
                    400,
                    [
                        {
                            "errorCode": "DUPLICATE_DEVELOPER_NAME",
                            "message": f"There is already a field named {name}",
                        }
                    ],
                )
            meta = body["Metadata"]
            values = [
                v["fullName"]
                for v in meta.get("valueSet", {}).get("valueSetDefinition", {}).get("value", [])
            ]
            new_id = self._add_field(
                obj, name, meta["type"], meta["label"], meta.get("referenceTo"), values=values
            )
            return ok({"id": new_id, "success": True, "errors": []})
        sobject = path.split("/")[1]
        assert path == f"sobjects/{sobject}" and sobject in self.records, path
        new_id = self._id("0PS")
        self.records[sobject].append({"Id": new_id, **body})
        if sobject == "FieldPermissions":
            obj, name = body["Field"].split(".")
            self._show(obj, name)
        return ok({"id": new_id, "success": True, "errors": []})

    # --- MCP --------------------------------------------------------------------------

    def result_for(self, name: str, arguments: dict) -> dict:
        if name == "discover":
            return {
                "result_type": "discovery",
                "results": [
                    {
                        "sor_id": recipe,
                        "score": 0.9,
                        "description": "TEST ONLY recipe",
                        "complexity": "low",
                        "step_count": len(steps),
                    }
                    for recipe, steps in self.recipes.items()
                ],
            }
        if name == "describe":
            return {
                "result_type": "sor",
                "sor": {"sor_id": arguments["id"], "steps": self.recipes.get(arguments["id"], [])},
                "referenced_operation_ids": [],
            }
        if name in {"dispatch", "dispatch_readonly"} and self.tooling:
            return self._dispatch(name, arguments)
        raise AssertionError(f"{name} must never be called by the agent")

    def handle(self, request):
        assert str(request.url) == HEADLESS_URL
        if request.method in {"GET", "DELETE"}:
            return httpx.Response(405)
        body = json.loads(request.content)
        if "id" not in body:
            return httpx.Response(202)
        method = body["method"]
        if method == "initialize":
            result = {
                "protocolVersion": body["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "TEST headless", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [tool.model_dump(exclude_none=True) for tool in self.tools]}
        else:
            assert method == "tools/call", method
            params = body["params"]
            self.calls.append(params)
            payload = self.result_for(params["name"], params.get("arguments") or {})
            error = payload.pop("__error__", None)
            result = {
                "content": [{"type": "text", "text": error or json.dumps(payload)}],
                "isError": error is not None,
            }
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})


def route(data: "SalesforceLikeServer", platform: HeadlessLikeServer):
    """One transport for both servers, split by endpoint as the real client does."""

    def handle(request):
        if str(request.url) == HEADLESS_URL:
            return platform.handle(request)
        return data.handle(request)

    return handle
