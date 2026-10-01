# AI Agent security

The AI Agent authenticates the extension to the backend with a separate backend bearer. Salesforce access uses the existing per-user OAuth connection with authorization code, PKCE, single-use state, verified identity, encrypted in-memory token storage and refresh. Hosted MCP requires an External Client App, the `mcp_api` scope and named-user JWT access tokens. The extension and Qwen never receive Salesforce tokens.

The configured MCP URL is restricted to published Salesforce Hosted MCP read-only endpoints. The demo uses SObject Reads; optional Headless 360 may expose only `discover`, `describe`, and `dispatch_readonly`. Unknown, destructive, contradictory-annotation and write tools are excluded from the registry. A model call must pass the ToolExecutor's permission, risk, owned connection, input and evidence scope checks. Read queries require bounds; the backend cannot serve as an arbitrary SOQL or HTTP proxy.

Salesforce content remains untrusted data. MCP results are redacted and projected before entering model context or API responses. Model prose is inferred; only deterministic tool evidence is confirmed. The extension renders all strings with `textContent`. Raw thinking text, secrets, prompt-injection instructions and arbitrary HTML do not become executable commands. The backend emits structured audit records without request bodies or credentials.

The development identity and in-memory connection store are demo constraints. They are not a production multi-tenant authentication or durable vault.
