"""Turn typed Salesforce results into canonical Evidence.

Deterministic and total: the same API result always produces the same evidence.
No model is involved, and there is no path by which an LLM can originate a
Salesforce fact — that is the whole point of placing this between the transport
and any future agent.

Coverage propagates rather than being reinterpreted. A `PARTIAL` query becomes
`PARTIAL` evidence carrying its limitation text, so "we stopped at 5,000
records" can never reach a conclusion as "there are 5,000 records".
"""

from app.intelligence.evidence import (
    Completeness,
    Evidence,
    EvidenceMethod,
    EvidenceSystem,
    Grounding,
)
from app.salesforce.api_models import (
    ApiKind,
    Coverage,
    SalesforceDescribeResult,
    SalesforceMetadataResult,
    SalesforceQueryResult,
)

_SYSTEM_OF = {
    ApiKind.REST: EvidenceSystem.SALESFORCE_REST,
    ApiKind.TOOLING: EvidenceSystem.SALESFORCE_TOOLING,
    ApiKind.METADATA: EvidenceSystem.SALESFORCE_METADATA,
}

_COMPLETENESS_OF = {
    Coverage.COMPLETE: Completeness.COMPLETE,
    Coverage.PARTIAL: Completeness.PARTIAL,
    Coverage.FAILED: Completeness.UNAVAILABLE,
}


def _confidence(coverage: Coverage) -> str:
    # A bounded read is still a direct observation of the records it returned;
    # it is the *absence* of further records that is unproven, which the
    # completeness field carries.
    return "high" if coverage is Coverage.COMPLETE else "medium"


def evidence_from_query(
    result: SalesforceQueryResult, *, claim: str, source_identifier: str
) -> Evidence:
    """Evidence for a SOQL read.

    The SOQL text is recorded as provenance so a later reader can see exactly
    what was asked. Record values go in `structured_data` as data, never as
    instructions.
    """
    coverage = result.coverage
    limitations = list(result.limitations)
    if coverage is Coverage.PARTIAL and result.total_size > result.record_count:
        limitations.append(
            f"Salesforce reported {result.total_size} matching records; "
            f"{result.record_count} were retrieved."
        )
    if coverage is Coverage.FAILED:
        limitations.append("The paged read failed part-way; retrieved records may be incomplete.")

    return Evidence(
        source_type=_SYSTEM_OF[result.api],
        method=EvidenceMethod.API_QUERY,
        source_identifier=source_identifier[:256],
        api=f"/services/data/v{result.api_version}/"
        + ("tooling/query" if result.api is ApiKind.TOOLING else "query"),
        tenant_id=result.tenant_id,
        org_id=result.org_id,
        connection_id=result.connection_id,
        retrieved_at=result.retrieved_at,
        structured_data={
            "record_count": result.record_count,
            "total_size": result.total_size,
            "pages_fetched": result.pages_fetched,
        },
        claim=claim[:1024],
        confidence=_confidence(coverage),  # type: ignore[arg-type]
        grounding=Grounding.CONFIRMED if coverage is not Coverage.FAILED else Grounding.UNKNOWN,
        completeness=_COMPLETENESS_OF[coverage],
        provenance=f"SOQL via {result.api.value} v{result.api_version}: {result.soql}"[:512],
        limitations=tuple(limitations),
    )


def evidence_from_describe(result: SalesforceDescribeResult, *, claim: str) -> Evidence:
    return Evidence(
        source_type=EvidenceSystem.SALESFORCE_REST,
        method=EvidenceMethod.API_READ,
        source_identifier=result.name[:256],
        api=f"/services/data/v{result.api_version}/sobjects/{result.name}/describe",
        tenant_id=result.tenant_id,
        org_id=result.org_id,
        connection_id=result.connection_id,
        retrieved_at=result.retrieved_at,
        structured_data={
            "object": result.name,
            "field_count": len(result.fields),
            "custom": result.custom,
            "queryable": result.queryable,
        },
        claim=claim[:1024],
        confidence=_confidence(result.coverage),  # type: ignore[arg-type]
        grounding=Grounding.CONFIRMED,
        completeness=_COMPLETENESS_OF[result.coverage],
        provenance=f"REST describe v{result.api_version}",
        limitations=result.limitations,
    )


def evidence_from_metadata(
    result: SalesforceMetadataResult, *, claim: str, operation: str
) -> Evidence:
    return Evidence(
        source_type=EvidenceSystem.SALESFORCE_METADATA,
        method=EvidenceMethod.API_READ,
        source_identifier=operation[:256],
        api=f"/services/Soap/m/{result.api_version}",
        tenant_id=result.tenant_id,
        org_id=result.org_id,
        connection_id=result.connection_id,
        retrieved_at=result.retrieved_at,
        structured_data={
            "type_count": len(result.types),
            "component_count": len(result.components),
        },
        claim=claim[:1024],
        confidence=_confidence(result.coverage),  # type: ignore[arg-type]
        grounding=Grounding.CONFIRMED,
        completeness=_COMPLETENESS_OF[result.coverage],
        provenance=f"Metadata API {operation} v{result.api_version}",
        limitations=result.limitations,
    )
