# AI Agent architecture

The existing browser Intelligence features remain client-side. The opt-in AI Agent page sends authenticated requests to the separate FastAPI backend. The backend owns its OAuth connection and token vault, AgentRuntime, ToolRegistry, ToolExecutor, official MCP SDK client, and canonical evidence. Qwen in Ollama sees only small tool schemas and bounded evidence, never credentials or trusted execution context.

The demo's Salesforce capability provider is Hosted MCP SObject Reads. A native API provider remains available by explicit configuration for existing Phase 3/4 behavior. Neither provider silently substitutes for the other during a run. The MCP adapter registers only discovered, locally reviewed read operations and attaches server/tool annotations and provenance to canonical ToolDefinitions and Evidence.

See [demo setup and boundaries](demo.md), [AI Agent security](security.md), and the [existing browser workbench architecture](architecture/index.md).
