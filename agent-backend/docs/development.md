# Development

Use Python 3.12–3.14 and uv; the lockfile records exact transitive versions and
artifact hashes. Python 3.13 was used for verification. All commands below run
inside `agent-backend/` unless stated otherwise.

## Setup and checks

```sh
uv sync --locked
uv run --locked uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
uv run --locked python -m pytest -q
uv run --locked python -m pytest tests/security -q
uv run --locked ruff check .
uv run --locked ruff format --check .
uv run --locked mypy app
uv run --locked python scripts/smoke_startup.py
```

The smoke script launches a real loopback server, probes liveness/readiness, and
terminates only its owned process tree. Tests use mock HTTP responses explicitly;
they do not pretend to supply live Salesforce evidence. Type checking is strict
for application code; tests and migration template code are linted.

On Windows, executable aliases for Python may be absent even when uv-managed
Python is installed. `uv sync --python 3.13` selects that interpreter.
If the default uv cache is restricted, use
`uv --cache-dir .uv-cache sync --locked --python 3.13`. The cache is ignored.
The equivalent direct test commands are `.venv\\Scripts\\python.exe -m pytest -q`,
`.venv\\Scripts\\ruff.exe check .` and `.venv\\Scripts\\mypy.exe app`.

Run `npm run test:unit` from the repository root for existing extension regression
checks. The backend does not require npm, the addon build, Salesforce CLI or Node.

## Optional local authentication

Copy `.env.example` to the ignored `.env`. Leave the defaults for health-only
development. To exercise chat, set `AGENT_AUTH_MODE=development`, generate a random
token and two UUIDs locally:

```sh
uv run python -c "import secrets, uuid; print(secrets.token_urlsafe(32)); print(uuid.uuid4()); print(uuid.uuid4())"
```

Put these into AGENT_DEV_BEARER_TOKEN, AGENT_DEV_TENANT_ID and AGENT_DEV_USER_ID.
Use the token as `Authorization: Bearer <local backend token>`. These are local
backend credentials, unrelated to Salesforce. Never commit the generated values.
Production mode prohibits this development authenticator. An injected authenticator
is the future integration seam; no JWT/JWKS/OIDC implementation is claimed.

## Settings

All settings use the AGENT_ prefix. `.env` is read from the current working
directory, secrets use masked values, unknown dotenv keys fail validation, and
empty optional environment variables are ignored. Configuration is immutable and
validated once per application factory.

| Variables (AGENT_ prefix omitted) | Defaults / constraints |
| --- | --- |
| ENVIRONMENT, AUTH_MODE | development, disabled; production blocks development auth |
| DEV_BEARER_TOKEN, DEV_TENANT_ID, DEV_USER_ID | absent; token ≥32 characters and UUIDs required for development auth |
| REQUEST_TIMEOUT_SECONDS | 30; >0 to 120 |
| SALESFORCE_TIMEOUT_SECONDS | 10; >0 to 60 |
| LLM_TIMEOUT_SECONDS | 20; >0 to 120 |
| MAX_AGENT_ITERATIONS, MAX_TOOL_CALLS | 3, 5; at most 20, 30 |
| MAX_CONTEXT_BYTES, MAX_EVIDENCE_ITEMS | 16384, 20; at most 131072 bytes, 100 records |
| MAX_REQUEST_BODY_BYTES | 32768; at most 1048576 |
| MAX_UPSTREAM_RESPONSE_BYTES | 262144; also bounds buffered API responses |
| MAX_CONCURRENT_REQUESTS | 16 per process; at most 256 |
| MAX_OUTPUT_TOKENS | 512; at most 4096 |
| SALESFORCE_API_VERSION | 66.0; configured version, not automatic latest-version discovery |
| LLM_PROVIDER, LLM_MODEL | disabled, absent; ollama/vllm require an explicit model |
| OLLAMA_BASE_URL | http://localhost:11434 |
| VLLM_BASE_URL | http://localhost:8001; origin only, adapter appends /v1 |
| LLM_API_KEY | absent; optional self-hosted provider authorization |
| DATABASE_URL | absent; postgresql+asyncpg or test-only sqlite+aiosqlite |

No Salesforce OAuth credentials are loaded from this configuration. OAuth and vault
provisioning remain deferred; there is no backdoor browser-session environment flag.

## Optional inference

Choose and install a model yourself; the project never downloads one and requires
no GPU. Set AGENT_LLM_PROVIDER to ollama or vllm and AGENT_LLM_MODEL to the exact
served name. Configure only the selected endpoint. Provider origins cannot include
credentials, queries, fragments or paths. Model availability is optional on startup
and readiness. Chat still returns the foundation response even with a model enabled.

The adapters use Ollama /api/chat (stream=false) or vLLM /v1/chat/completions.
Streaming/structured output/tool calling are not implemented; capabilities report
this explicitly. A cloud OpenAI account or OpenAI API key is not required.

## Persistence

There are no application tables or revision files yet. Engine construction does not
connect. The configured database is probed only by readiness or explicit sessions.
The development-only aiosqlite dependency supports deterministic tests.

To introduce persistence in a later phase, define tenant-qualified models, add
repository and isolation tests, set AGENT_DATABASE_URL, then create/review an Alembic
revision with `uv run alembic revision --autogenerate -m "describe change"`.
Run `uv run alembic upgrade head` as an explicit deployment step; startup never
creates tables or automatically migrates. SQLAlchemy tenant sessions alone are not
row-level security. The Alembic environment does not embed credentials in its ini.

## Containers

```sh
docker compose config --quiet
docker compose build
docker compose up -d
docker compose exec -T backend python -c "import os; assert os.getuid() == 10001; print('PASS: non-root')"
docker compose down
```

Compose starts only the backend by default and binds localhost. It applies a
read-only filesystem, temporary /tmp, dropped capabilities, no-new-privileges,
PID/memory limits and a non-root image user. It does not start or install a model.
An optional .env supplies configuration; keep it private.

Inside Docker, localhost refers to the container. Use
http://host.docker.internal:11434 or :8001 for an independently running host
provider. Compose defines that host mapping; if you copied .env.example, update
its endpoint values before enabling providers.

The Dockerfile uses uv 0.11.13 and a locked production dependency installation,
a slim Python base, a separate build stage and UID/GID 10001. Build context is an
allowlist; .env, tests, caches and local secrets are excluded. The production
image has no reload flag and default auth remains fail-closed. Image tags should
be pinned to reviewed digests and scanned as part of the future release pipeline.

For optional PostgreSQL, create a private .secrets/postgres-password file first
and run `docker compose --profile database up -d postgres`. The database is not
published to a host port. Set AGENT_DATABASE_URL to an asyncpg URL using service
hostname postgres and database/user agent, then recreate backend. The secret file
is ignored and mounted only into PostgreSQL. No password is provided by this repo.
Do not run `docker compose config` without --quiet when private environment values
are configured.
