from typing import Literal

from app.common.models import StrictModel
from app.security.authorization import ToolRisk
from app.tools.base import Tool, ToolDefinition, ToolOutput, ToolScope


class StatusInput(StrictModel):
    pass


class StatusOutput(ToolOutput):
    # Named backend_state, not status: ToolOutput.status is the execution
    # envelope and must not be shadowed by a tool-specific value.
    backend_state: Literal["available"] = "available"
    salesforce_queried: Literal[False] = False


class BackendStatusTool(Tool[StatusInput, StatusOutput]):
    definition = ToolDefinition(
        name="backend_status",
        version=1,
        description="Report backend availability. Performs no Salesforce operation.",
        required_permissions=frozenset({"backend:status"}),
        risk=ToolRisk.READ_ONLY,
        timeout_seconds=5.0,
        parameters=(),
        returns="A liveness marker. Establishes nothing about any Salesforce org.",
        limitations=("Says nothing about Salesforce connectivity or org state.",),
    )
    input_schema = StatusInput
    output_schema = StatusOutput

    async def execute(self, scope: ToolScope, arguments: StatusInput) -> StatusOutput:
        return StatusOutput()
