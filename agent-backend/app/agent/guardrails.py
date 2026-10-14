from dataclasses import dataclass

from app.common.errors import ResourceLimitError


@dataclass
class ExecutionBudget:
    max_iterations: int
    max_tool_calls: int
    iterations: int = 0
    tool_calls: int = 0

    def next_iteration(self) -> None:
        if self.iterations >= self.max_iterations:
            raise ResourceLimitError()
        self.iterations += 1

    def next_tool_call(self) -> None:
        if self.tool_calls >= self.max_tool_calls:
            raise ResourceLimitError()
        self.tool_calls += 1
