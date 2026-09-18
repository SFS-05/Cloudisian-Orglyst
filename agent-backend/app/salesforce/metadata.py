"""Read-only Salesforce Metadata API client.

The Metadata API is SOAP, so this module owns the small amount of XML the
backend needs. Two operations are implemented:

  describeMetadata  -> which metadata types this org exposes
  listMetadata      -> which components exist for a type

`retrieve` is deliberately **not** implemented. It is an asynchronous job that
returns a base64 zip, and doing it safely needs job polling, archive bounds and
zip-bomb defence — a phase of its own rather than a footnote in this one. Deploy,
create, update and delete are out of scope entirely: this client is read-only by
construction, not by convention.

XML is parsed with `defusedxml`. The stdlib parser is documented as unsafe
against maliciously constructed data, and Salesforce metadata is untrusted input
here: labels and descriptions are attacker-influenced in any org that accepts
user-created metadata.
"""

from datetime import UTC, datetime
from typing import Protocol
from xml.etree.ElementTree import Element  # noqa: S405 - types only; parsing uses defusedxml

# defusedxml ships no type stubs; the parse result is narrowed explicitly below.
from defusedxml.ElementTree import ParseError, fromstring  # type: ignore[import-untyped]

from app.common.errors import SalesforceError
from app.config.settings import Settings
from app.salesforce.api_models import (
    ApiKind,
    Coverage,
    MetadataComponent,
    MetadataTypeInfo,
    SalesforceMetadataResult,
)
from app.salesforce.models import SalesforceConnection
from app.salesforce.rest import validate_api_name
from app.salesforce.transport import SalesforceTransport
from app.security.authorization import require_permission
from app.security.tenant import TenantContext

SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/"
META_NS = "http://soap.sforce.com/2006/04/metadata"

# listMetadata accepts at most three queries per call (Salesforce limit).
MAX_LIST_QUERIES = 3
# Metadata responses are larger than JSON reads; bounded well below the process
# limit so a hostile or huge org cannot exhaust memory.
MAX_METADATA_BYTES = 8 * 1024 * 1024
MAX_COMPONENTS = 10_000


class SalesforceMetadataClient(Protocol):
    """Read-only contract. No deploy, retrieve, create, update or delete."""

    async def describe_metadata(
        self, context: TenantContext, connection: SalesforceConnection
    ) -> SalesforceMetadataResult: ...

    async def list_metadata(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        metadata_type: str,
        *,
        folder: str | None = ...,
    ) -> SalesforceMetadataResult: ...


def _escape(value: str) -> str:
    """Escape a value before it enters the SOAP body.

    Type and folder names are validated as API names first, so this is defence
    in depth against XML injection rather than the only barrier.
    """
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def _text(node: Element | None) -> str:
    return (node.text or "").strip() if node is not None else ""


class ReadOnlyMetadataClient:
    def __init__(self, transport: SalesforceTransport, settings: Settings) -> None:
        self._transport = transport
        self._settings = settings

    @property
    def _version(self) -> str:
        return self._settings.salesforce_api_version

    def _endpoint(self) -> str:
        return f"/services/Soap/m/{self._version}"

    async def describe_metadata(
        self, context: TenantContext, connection: SalesforceConnection
    ) -> SalesforceMetadataResult:
        """List the metadata types this org exposes."""
        require_permission(context, "salesforce:metadata:read")
        body = (
            f"<met:describeMetadata><met:asOfVersion>{self._version}"
            "</met:asOfVersion></met:describeMetadata>"
        )
        root = await self._call(context, connection, "describeMetadata", body)
        types: list[MetadataTypeInfo] = []
        for node in root.iter(f"{{{META_NS}}}metadataObjects"):
            xml_name = _text(node.find(f"{{{META_NS}}}xmlName"))
            if not xml_name:
                continue
            types.append(
                MetadataTypeInfo(
                    xml_name=xml_name[:128],
                    directory_name=_text(node.find(f"{{{META_NS}}}directoryName"))[:128],
                    in_folder=_text(node.find(f"{{{META_NS}}}inFolder")).lower() == "true",
                    child_xml_names=tuple(
                        (child.text or "").strip()[:128]
                        for child in node.findall(f"{{{META_NS}}}childXmlNames")
                        if (child.text or "").strip()
                    ),
                )
            )
        return self._result(connection, types=tuple(types))

    async def list_metadata(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        metadata_type: str,
        *,
        folder: str | None = None,
    ) -> SalesforceMetadataResult:
        """List components of one metadata type."""
        require_permission(context, "salesforce:metadata:read")
        name = validate_api_name(metadata_type)
        folder_xml = ""
        if folder is not None:
            folder_xml = f"<met:folder>{_escape(validate_api_name(folder))}</met:folder>"
        body = (
            "<met:listMetadata><met:queries>"
            f"<met:type>{_escape(name)}</met:type>{folder_xml}"
            f"</met:queries><met:asOfVersion>{self._version}</met:asOfVersion></met:listMetadata>"
        )
        root = await self._call(context, connection, "listMetadata", body)

        components: list[MetadataComponent] = []
        coverage, limitations = Coverage.COMPLETE, []
        for node in root.iter(f"{{{META_NS}}}result"):
            full_name = _text(node.find(f"{{{META_NS}}}fullName"))
            if not full_name:
                continue
            if len(components) >= MAX_COMPONENTS:
                coverage = Coverage.PARTIAL
                limitations.append(
                    f"Stopped at {MAX_COMPONENTS} components; the org holds more of this type."
                )
                break
            components.append(
                MetadataComponent(
                    full_name=full_name[:512],
                    type=(_text(node.find(f"{{{META_NS}}}type")) or name)[:128],
                    id=_text(node.find(f"{{{META_NS}}}id"))[:64],
                    namespace_prefix=_text(node.find(f"{{{META_NS}}}namespacePrefix"))[:64],
                    manageable_state=_text(node.find(f"{{{META_NS}}}manageableState"))[:64],
                    created_by_name=_text(node.find(f"{{{META_NS}}}createdByName"))[:255],
                    last_modified_by_name=_text(node.find(f"{{{META_NS}}}lastModifiedByName"))[
                        :255
                    ],
                    last_modified_date=_text(node.find(f"{{{META_NS}}}lastModifiedDate"))[:64],
                )
            )
        return self._result(
            connection,
            components=tuple(components),
            coverage=coverage,
            limitations=tuple(limitations),
        )

    # --- SOAP plumbing ------------------------------------------------------

    async def _call(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        operation: str,
        body: str,
    ) -> Element:
        token_placeholder = "{{SESSION}}"
        envelope = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<soapenv:Envelope xmlns:soapenv="{SOAP_NS}" xmlns:met="{META_NS}">'
            f"<soapenv:Header><met:SessionHeader><met:sessionId>{token_placeholder}"
            "</met:sessionId></met:SessionHeader></soapenv:Header>"
            f"<soapenv:Body>{body}</soapenv:Body></soapenv:Envelope>"
        )
        # The transport injects the bearer; the Metadata API wants it in the
        # envelope too. It is substituted at the last moment and the assembled
        # bytes are never logged.
        text, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.METADATA,
            operation=operation,
            method="POST",
            path=self._endpoint(),
            headers={"Content-Type": "text/xml; charset=UTF-8", "SOAPAction": '""'},
            content=await self._with_session(context, connection, envelope, token_placeholder),
            accept="text/xml",
            max_bytes=MAX_METADATA_BYTES,
        )
        if not isinstance(text, str) or not text.strip():
            raise SalesforceError()
        try:
            parsed = fromstring(text)
        except (ParseError, ValueError):
            raise SalesforceError() from None
        if not isinstance(parsed, Element):
            raise SalesforceError()
        root: Element = parsed
        fault = root.find(f".//{{{SOAP_NS}}}Fault")
        if fault is not None:
            # faultstring can echo submitted values; it is never surfaced.
            raise SalesforceError()
        return root

    async def _with_session(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        envelope: str,
        placeholder: str,
    ) -> bytes:
        token = await self._transport._auth.access_token(context, connection)
        return envelope.replace(placeholder, _escape(token.access_token.get_secret_value())).encode(
            "utf-8"
        )

    def _result(
        self,
        connection: SalesforceConnection,
        *,
        types: tuple[MetadataTypeInfo, ...] = (),
        components: tuple[MetadataComponent, ...] = (),
        coverage: Coverage = Coverage.COMPLETE,
        limitations: tuple[str, ...] = (),
    ) -> SalesforceMetadataResult:
        return SalesforceMetadataResult(
            types=types,
            components=components,
            coverage=coverage,
            limitations=limitations,
            api_version=self._version,
            org_id=connection.org_id,
            connection_id=connection.connection_id,
            tenant_id=connection.tenant_id,
            retrieved_at=datetime.now(UTC),
        )
