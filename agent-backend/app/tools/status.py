from typing import Literal

from app.common.models import StrictModel
from app.security.authorization import ToolRisk
from app.tools.base import Tool, ToolDefinition, ToolOutput, ToolScope


class StatusInput(StrictModel):
    pass


class StatusOutput(ToolOutput):
    status: Literal["foundation_only"] = "foundation_only"
    salesforce_queried: Literal[False] = False


class BackendStatusTool(Tool[StatusInput, StatusOutput]):
    definition = ToolDefinition(
        name="backend_status",
        description="Report backend foundation availability; performs no Salesforce operation.",
        required_permissions=frozenset({"backend:status"}),
        risk=ToolRisk.READ_ONLY,
    )
    input_schema = StatusInput
    output_schema = StatusOutput

    async def execute(self, scope: ToolScope, arguments: StatusInput) -> StatusOutput:
        return StatusOutput()
