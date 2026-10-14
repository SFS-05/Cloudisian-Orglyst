"""The tool registry.

Registration is where a tool's safety properties are checked once, so the
executor does not have to re-derive them on every call:

  - risk above the registry's ceiling is refused outright. The default
    ceiling is ANALYSIS, so a WRITE tool cannot be registered unless an
    AgentPermissionPolicy raised the ceiling for this registry. The planner is
    never trusted to avoid calling one — without that policy it is not there.
  - a tool above ANALYSIS must require confirmation or be a WRITE the policy
    allows without it; DESTRUCTIVE and ADMIN tools must always require it.
  - a tool with no declared permissions is refused, so "forgot to authorize"
    fails loudly at startup instead of silently allowing everything.
  - an input schema containing tenant, org, connection or a URL field is
    refused, which is what makes "context is not an argument" structural rather
    than a convention.
  - duplicate name+version is refused, so a second registration cannot silently
    shadow the first.

Ordering is deterministic (name, then version) so tests and any future LLM
schema generation see a stable list.
"""

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from pydantic import BaseModel, JsonValue, ValidationError

from app.common.errors import ToolAuthorizationError, ToolValidationError
from app.security.authorization import READ_RISKS, ToolRisk
from app.tools.base import (
    RESERVED_INPUT_FIELDS,
    Tool,
    ToolDefinition,
    ToolOutput,
    ToolScope,
)

EXECUTABLE_RISKS = READ_RISKS
NAME_PATTERN = re.compile(r"[a-z][a-z0-9_]{0,63}")


class DuplicateToolError(ValueError):
    """A tool with this name and version is already registered."""


@dataclass(frozen=True)
class RegisteredTool:
    definition: ToolDefinition
    input_schema: type[BaseModel]
    output_schema: type[ToolOutput]
    invoke: Callable[[ToolScope, dict[str, JsonValue]], Awaitable[ToolOutput]]

    @property
    def key(self) -> str:
        return self.definition.qualified_name


class ToolRegistry:
    def __init__(self, allowed_risks: frozenset[ToolRisk] = EXECUTABLE_RISKS) -> None:
        self._tools: dict[str, RegisteredTool] = {}
        self.allowed_risks = allowed_risks

    def register[InputT: BaseModel, OutputT: ToolOutput](self, tool: Tool[InputT, OutputT]) -> None:
        definition = tool.definition
        if definition.risk not in self.allowed_risks:
            # Structural: a tool above the policy ceiling cannot enter the
            # registry, so no planner prompt is load-bearing for this.
            raise ToolAuthorizationError()
        if (
            definition.risk in {ToolRisk.DESTRUCTIVE, ToolRisk.ADMIN}
            and not definition.requires_confirmation
        ):
            raise ToolAuthorizationError()
        if not definition.required_permissions:
            raise ValueError("Every tool must require explicit authorization")
        if not NAME_PATTERN.fullmatch(definition.name):
            raise ValueError("Invalid tool name")
        if definition.version < 1:
            raise ValueError("Tool version must be positive")
        if definition.timeout_seconds <= 0 or definition.timeout_seconds > 120:
            raise ValueError("Tool timeout must be between 0 and 120 seconds")

        reserved = RESERVED_INPUT_FIELDS & set(tool.input_schema.model_fields)
        if reserved:
            raise ValueError(f"Tool input may not accept execution context: {sorted(reserved)}")
        if definition.qualified_name in self._tools:
            raise DuplicateToolError(f"{definition.qualified_name} is already registered")

        async def invoke(scope: ToolScope, arguments: dict[str, JsonValue]) -> ToolOutput:
            try:
                parsed = tool.input_schema.model_validate(
                    arguments, strict=True, by_name=True, by_alias=True
                )
            except ValidationError:
                raise ToolValidationError() from None
            result = await tool.execute(scope, parsed)
            try:
                # Dump and re-validate: model_construct/model_copy must not
                # bypass output checks, so a tool cannot fabricate a shape.
                return tool.output_schema.model_validate(result.model_dump(), strict=True)
            except (ValidationError, AttributeError):
                raise ToolValidationError() from None

        self._tools[definition.qualified_name] = RegisteredTool(
            definition,
            tool.input_schema,
            tool.output_schema,
            invoke,
        )

    def get(self, name: str, version: int | None = None) -> RegisteredTool:
        """Look a tool up by name, or by name and explicit version.

        Without a version the highest registered one wins, so a caller that does
        not care tracks the newest while a pinned caller stays pinned.
        """
        if version is not None:
            found = self._tools.get(f"{name}.v{version}")
            if found is None:
                raise ToolValidationError()
            return found
        candidates = [tool for tool in self._tools.values() if tool.definition.name == name]
        if not candidates:
            raise ToolValidationError()
        return max(candidates, key=lambda tool: tool.definition.version)

    def has(self, name: str, version: int | None = None) -> bool:
        try:
            self.get(name, version)
        except ToolValidationError:
            return False
        return True

    def list(self) -> tuple[RegisteredTool, ...]:
        """Every registered tool, ordered by name then version."""
        return tuple(
            sorted(
                self._tools.values(),
                key=lambda tool: (tool.definition.name, tool.definition.version),
            )
        )

    def definitions(self) -> tuple[ToolDefinition, ...]:
        return tuple(tool.definition for tool in self.list())

    def names(self) -> tuple[str, ...]:
        """Distinct tool names, sorted. Kept for existing callers."""
        return tuple(sorted({tool.definition.name for tool in self._tools.values()}))

    def __len__(self) -> int:
        return len(self._tools)
