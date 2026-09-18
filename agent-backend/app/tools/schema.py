"""Canonical, provider-neutral tool schema.

A future planner needs tool definitions in whatever shape its model server
expects. This module produces one internal representation; provider adapters
(OpenAI-style functions, Anthropic-style tools, an Ollama variant) convert from
it later. Nothing here names a provider, so adding one is an adapter rather
than a change to every tool.

Only what a model needs to *choose* a tool is exported. Permissions, risk and
timeouts are enforcement concerns and stay on the server — telling a model the
risk level would invite it to reason about the policy instead of the task.
"""

from typing import Any

from pydantic import BaseModel

from app.tools.base import RESERVED_INPUT_FIELDS, ToolDefinition


def json_schema_for(model: type[BaseModel]) -> dict[str, Any]:
    """A pruned JSON Schema for a tool's input model.

    Pydantic's own schema is the source of truth; this strips titles and
    definition noise that adds tokens without helping a model choose.
    """
    schema = model.model_json_schema()
    schema.pop("title", None)
    properties = schema.get("properties")
    if isinstance(properties, dict):
        for value in properties.values():
            if isinstance(value, dict):
                value.pop("title", None)
    return schema


def describe(definition: ToolDefinition, input_model: type[BaseModel]) -> dict[str, Any]:
    """One tool, in the canonical internal shape."""
    parameters = json_schema_for(input_model)
    documented = {parameter.name: parameter.description for parameter in definition.parameters}
    properties = parameters.get("properties")
    if isinstance(properties, dict):
        for name, value in properties.items():
            if isinstance(value, dict) and name in documented:
                value["description"] = documented[name]
    return {
        "name": definition.name,
        "version": definition.version,
        "description": definition.description,
        "parameters": parameters,
        "returns": definition.returns,
        "limitations": list(definition.limitations),
    }


def catalogue(
    items: tuple[tuple[ToolDefinition, type[BaseModel]], ...],
) -> list[dict[str, Any]]:
    """Every tool, in registry order, ready for a provider adapter."""
    return [describe(definition, model) for definition, model in items]


def assert_no_context_parameters(input_model: type[BaseModel]) -> None:
    """Guard used by tests: a published schema must not invite context values.

    If a parameter named `connection_id` ever reached a model, the model would
    try to supply one — and the whole "context is not an argument" property
    would depend on the server ignoring it rather than on it never being asked.
    """
    leaked = RESERVED_INPUT_FIELDS & set(input_model.model_fields)
    if leaked:
        raise AssertionError(f"Tool schema exposes execution context: {sorted(leaked)}")
