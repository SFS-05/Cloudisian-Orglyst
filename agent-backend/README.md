# Salesforce Agent Backend — Phase 1

An independent Python/FastAPI application beside Salesforce Inspector Reloaded's
`../addon/`. The extension is unchanged. This foundation is **not a complete agent
or a production-ready SaaS service**.

Implemented: startup and health, fail-closed backend authentication, tenant context,
typed read-only tool policy, evidence scoping, minimized context, safe logging/errors,
resource budgets, optional self-hosted LLM adapters, a read-only Salesforce transport
contract, and SQLAlchemy/Alembic infrastructure.

`POST /api/v1/agent/chat` returns an authenticated `foundation_only` response.
It does not contact Salesforce or an LLM. Only `backend_status` is registered.
No metadata is stored and no Salesforce mutations exist.

## Run

Python 3.12–3.14 is supported; development was checked with Python 3.13.
Install uv separately, then from this directory:

```sh
uv sync --locked
uv run --locked uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
```

No `.env`, credentials, database, GPU, Ollama, or model download is required.
Open `http://127.0.0.1:8000/health`, `/ready`, or `/docs`.
Chat returns 401 until a backend authenticator is configured.
See [development](docs/development.md) for local identity setup, Docker, and providers.

## Validate

```sh
uv run --locked python -m pytest -q
uv run --locked ruff check .
uv run --locked ruff format --check .
uv run --locked mypy app
uv run --locked python scripts/smoke_startup.py
docker compose build
docker compose up -d
docker compose exec -T backend python -c "import os; assert os.getuid() == 10001; print('PASS: non-root')"
```

Dependencies and hashes are recorded in `uv.lock`; CI should use `--locked`.
Tests use local HTTP mock transports; no live org/model is required.
See [verification](docs/verification.md) for the actual environment results.

## Boundaries

Request → authenticated tenant → authorization → bounded orchestrator →
typed tool router → scoped evidence → minimized context → validated response.

Phase 1 stops after the local status tool. The connector, context builder, and LLM
adapters are exercised independently; they do not imply a complete analysis loop.
Future model output must be checked against deterministic claims before publication.

- [Architecture and extension reuse assessment](docs/architecture.md)
- [Security and remaining production work](docs/security.md)
- [Versioned API contract](docs/api-contract.md)
- [Local development and configuration](docs/development.md)
