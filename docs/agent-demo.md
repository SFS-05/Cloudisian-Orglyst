# Standalone Salesforce Inspector AI demo

The demo UI is a separate React application in `agent-demo/`. It does not run inside the Chrome extension and does not use a browser Salesforce session. The browser calls the existing authenticated backend, which owns OAuth and executes the established agent path.

```text
Browser (localhost:5173)
  -> POST /api/v1/agent/chat (127.0.0.1:8000)
  -> AgentRuntime -> OllamaProvider -> installed Qwen model
  -> canonical ToolCall -> ToolRegistry -> ToolExecutor
  -> Salesforce Hosted MCP -> connected Salesforce org
  -> canonical Evidence -> OllamaProvider -> grounded answer
  -> browser conversation
```

The primary MCP URL is `https://api.salesforce.com/platform/mcp/v1/platform/sobject-all`. That remote catalog includes broader operations, but the backend allowlist registers only `getObjectSchema`, `soqlQuery`, `find`, and `getRelatedRecords`. Unreviewed and write-capable tools are counted as blocked and never reach the model or executor.

## Prerequisites

- Python 3.12–3.14 and `uv`
- Node.js 20 or newer and npm
- Ollama running locally
- The already installed `Qwen/Qwen3-1.7B-GGUF` model
- A Salesforce External Client App and permission to activate Salesforce Hosted MCP

Check the installed model without downloading anything:

```powershell
ollama list
ollama show hf.co/Qwen/Qwen3-1.7B-GGUF:latest
```

Use the exact tag printed by `ollama list` for `AGENT_LLM_MODEL`. On this machine it was detected as `hf.co/Qwen/Qwen3-1.7B-GGUF:latest`.

## Backend configuration

From `agent-backend/`, install the locked environment and create the local ignored configuration if one does not already exist:

```powershell
uv sync --locked --python 3.13
uv run python scripts/bootstrap_demo.py
```

The bootstrap detects an installed model, generates the explicit development identity and encryption key, and never downloads a model or overwrites an existing `.env`. Verify these values in the ignored `agent-backend/.env`:

```dotenv
AGENT_ENVIRONMENT=development
AGENT_AUTH_MODE=development
AGENT_DEV_SALESFORCE_READ_ENABLED=true
AGENT_LLM_PROVIDER=ollama
AGENT_LLM_MODEL=hf.co/Qwen/Qwen3-1.7B-GGUF:latest
AGENT_OLLAMA_BASE_URL=http://127.0.0.1:11434
AGENT_SALESFORCE_PROVIDER=mcp
AGENT_MCP_SERVER_URL=https://api.salesforce.com/platform/mcp/v1/platform/sobject-all
AGENT_SALESFORCE_SCOPES=api mcp_api refresh_token
AGENT_DEMO_ORIGINS=["http://localhost:5173"]
```

`AGENT_AUTH_MODE=development` is rejected in production. CORS accepts only configured exact loopback origins; wildcard origins are invalid.

## Salesforce OAuth and Hosted MCP

In Salesforce Setup:

1. Activate the SObject Hosted MCP capability required by your org.
2. Create an External Client App with authorization-code flow and PKCE.
3. Set its exact callback URL to `http://127.0.0.1:8000/api/v1/auth/salesforce/complete`.
4. Grant `api`, `mcp_api`, and `refresh_token` scopes. The `api` scope lets the
   read-only Flow tool enrich the MCP inventory result with Metadata API
   `readMetadata`; it never enables a write tool.
5. Enable named-user JWT access tokens for Hosted MCP.
6. For this server-side client, require the client secret for the web-server flow.

Add these values only to `agent-backend/.env`:

```dotenv
AGENT_SALESFORCE_CLIENT_ID=<external client app consumer key>
AGENT_SALESFORCE_CLIENT_SECRET=<external client app consumer secret>
AGENT_SALESFORCE_REDIRECT_URI=http://127.0.0.1:8000/api/v1/auth/salesforce/complete
```

For a sandbox, use `https://test.salesforce.com` and `https://api.salesforce.com/platform/mcp/v1/sandbox/platform/sobject-all`. The backend accepts only exact published Salesforce endpoints from its configuration allowlist.

## Start the applications

Start the backend from `agent-backend/`:

```powershell
uv run uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
```

The working directory matters because `app` and the ignored `.env` live inside `agent-backend/`. From the repository root, use the checked startup wrapper instead:

```powershell
.\scripts\start-agent-backend.ps1
```

The server intentionally remains in the foreground, so the prompt does not return while it is running. The wrapper prints the health URL and detects an already-running backend instead of trying to start a second copy on port 8000.

Or use uv's explicit working-directory option from the repository root:

```powershell
uv run --directory agent-backend uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
```

Start the UI from `agent-demo/` in another terminal:

```powershell
npm install
npm run dev
```

Open `http://localhost:5173`. Enter the local value configured as `AGENT_DEV_BEARER_TOKEN`; the UI keeps it only in current React state. Click **Connect Salesforce**. The backend redeems the single-use state and authorization code at the fixed completion URL, encrypts the Salesforce tokens, and sends the UI only a connection-complete notification. The UI also polls its authenticated connection list so popup messaging is not a single point of failure.

The status panel reports Salesforce, Agent, Ollama, model, MCP server, and discovered/allowed/blocked tool counts. It never renders OAuth tokens, authorization headers, MCP credentials, or internal reasoning.

## Demo questions

- `What fields does the Account object have?`
- `Tell me about the Account object.`
- `Show me the top 10 Accounts by annual revenue.`
- `Find Acme Corp.`
- `Show Contacts related to Account 001...`
- `What does the Add Case Comment Flow contain?`

An unspecified request for “top Accounts” asks which ranking field to use. Named Flow
questions use a bounded MCP `FlowDefinitionView` lookup and, when Salesforce permits it,
a bounded Metadata API `readMetadata` projection of that Flow's elements and references.
Field dependency, impact, and permission questions remain unavailable unless a reviewed
read-only provider supplies those capabilities.

## Evaluation and quality gates

The evaluator has explicit modes and never falls back between them:

```powershell
uv run python scripts/evaluate_demo_agent.py --mode test
uv run python scripts/evaluate_demo_agent.py --mode real
```

`test` uses deterministic synthetic MCP and model responses. `real` safely reads the development token from the process environment first and then from the ignored backend `.env`. It requires the running backend, installed model, and one live owned Salesforce connection. It prints the question, model, selected canonical tool, MCP tool, execution status, evidence count, final answer, and latency for three questions.

```powershell
cd agent-backend
uv run pytest
uv run mypy .
uv run ruff check .
uv run ruff format --check .
uv run python scripts/smoke_startup.py

cd ..\agent-demo
npm test
npm run build

cd ..
npm run test:unit
```

## Troubleshooting

- **Ollama unavailable:** start Ollama, run `ollama list`, and verify `AGENT_OLLAMA_BASE_URL`.
- **Model unavailable:** copy the exact installed tag into `AGENT_LLM_MODEL`; do not pull a different model.
- **401 from the UI:** enter the backend development token, never a Salesforce token.
- **CORS error:** open exactly `http://localhost:5173` and include it in `AGENT_DEMO_ORIGINS`.
- **OAuth popup does not open:** allow popups for localhost and retry.
- **OAuth or MCP 401:** verify External Client App propagation, scopes, named-user JWT, callback URL, environment URL, and org access.
- **No connection after restart:** the demo connection store is in memory; authorize again.
- **Partial result:** inspect limitations and evidence completeness. A timeout or bounded query is not proof that records do not exist.
- **Slow response:** Qwen3-1.7B runs on CPU. The UI separates browser total, backend, model, and MCP/tool time.

Current real-org status: **REAL DEMO VALIDATED: NO**. No live Salesforce connection is configured in this workspace, so no real results are claimed.
