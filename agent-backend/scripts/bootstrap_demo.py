"""Create a local development .env once, using the installed Ollama model; no downloads."""

import json
import secrets
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from uuid import uuid4

from app.security.crypto import generate_key

PREFERRED = "hf.co/Qwen/Qwen3-1.7B-GGUF:latest"


def installed_models() -> list[str]:
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=3) as response:
            data = json.load(response)
        return [
            str(item["name"])
            for item in data.get("models", [])
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        ]
    except (urllib.error.URLError, TimeoutError, ValueError):
        return []


def main() -> None:
    target = Path(__file__).resolve().parents[1] / ".env"
    if target.exists():
        print("Existing .env preserved. Edit it locally; do not paste credentials into chat.")
        return
    models = installed_models()
    if not models:
        raise SystemExit(
            "Ollama is unavailable or has no installed models. Start Ollama and run ollama list."
        )
    model = PREFERRED if PREFERRED in models else models[0]
    values = [
        "AGENT_ENVIRONMENT=development",
        "AGENT_AUTH_MODE=development",
        "AGENT_DEV_SALESFORCE_READ_ENABLED=true",
        f"AGENT_DEV_BEARER_TOKEN={secrets.token_urlsafe(48)}",
        f"AGENT_DEV_TENANT_ID={uuid4()}",
        f"AGENT_DEV_USER_ID={uuid4()}",
        f"AGENT_TOKEN_ENCRYPTION_KEY={generate_key()}",
        "AGENT_LLM_PROVIDER=ollama",
        f"AGENT_LLM_MODEL={model}",
        "AGENT_OLLAMA_BASE_URL=http://127.0.0.1:11434",
        "AGENT_LLM_TIMEOUT_SECONDS=100",
        "AGENT_AGENT_TIMEOUT_SECONDS=220",
        "AGENT_REQUEST_TIMEOUT_SECONDS=240",
        "AGENT_SALESFORCE_PROVIDER=mcp",
        "AGENT_MCP_SERVER_URL=https://api.salesforce.com/platform/mcp/v1/platform/sobject-all",
        "AGENT_SALESFORCE_SCOPES=api mcp_api refresh_token",
        'AGENT_DEMO_ORIGINS=["http://localhost:5173"]',
        "# External Client App client ID: AGENT_SALESFORCE_CLIENT_ID=",
        "# External Client App client secret: AGENT_SALESFORCE_CLIENT_SECRET=",
        "# Exact ECA callback URL: AGENT_SALESFORCE_REDIRECT_URI=http://127.0.0.1:8000/api/v1/auth/salesforce/complete",
        "",
    ]
    with target.open("x", encoding="utf-8") as stream:
        stream.write("\n".join(values))
    print(f"Created local .env for installed model: {model}")
    print("Add the three External Client App values locally.")


if __name__ == "__main__":
    main()
