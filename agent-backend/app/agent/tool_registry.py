import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TypeVar

from pydantic import BaseModel, JsonValue, ValidationError

from app.common.errors import ToolAuthorizationError, ToolValidationError
from app.security.authorization import ToolRisk
from app.tools.base import Tool, ToolDefinition, ToolOutput, ToolScope

InputT = TypeVar("InputT", bound=BaseModel)
OutputT = TypeVar("OutputT", bound=ToolOutput)


@dataclass(frozen=True)
class RegisteredTool:
    definition: ToolDefinition
    input_schema: type[BaseModel]
    output_schema: type[ToolOutput]
    invoke: Callable[[ToolScope, dict[str, JsonValue]], Awaitable[ToolOutput]]


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, RegisteredTool] = {}

    def register(self, tool: Tool[InputT, OutputT]) -> None:
        definition = tool.definition
        if definition.risk not in {ToolRisk.READ_ONLY, ToolRisk.ANALYSIS}:
            raise ToolAuthorizationError()
        if not definition.required_permissions:
            raise ValueError("Every tool must require explicit authorization")
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", definition.name):
            raise ValueError("Invalid tool name")
        if definition.name in self._tools:
            raise ValueError("Duplicate tool name")

        async def invoke(scope: ToolScope, arguments: dict[str, JsonValue]) -> ToolOutput:
            try:
                parsed = tool.input_schema.model_validate(arguments, strict=True)
            except ValidationError:
                raise ToolValidationError() from None
            result = await tool.execute(scope, parsed)
            try:
                # Dump and validate again: model_construct/model_copy must not bypass output checks.
                return tool.output_schema.model_validate(result.model_dump(), strict=True)
            except (ValidationError, AttributeError):
                raise ToolValidationError() from None

        self._tools[definition.name] = RegisteredTool(
            definition,
            tool.input_schema,
            tool.output_schema,
            invoke,
        )

    def get(self, name: str) -> RegisteredTool:
        try:
            return self._tools[name]
        except KeyError:
            raise ToolValidationError() from None

    def names(self) -> tuple[str, ...]:
        return tuple(sorted(self._tools))
