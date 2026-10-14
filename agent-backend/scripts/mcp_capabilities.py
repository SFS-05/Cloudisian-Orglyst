"""Developer diagnostic: every discovered Salesforce MCP tool and why it is allowed.

Reads the running backend's /api/v1/agent/capabilities (the backend owns the
Salesforce connection; this script never sees a Salesforce credential).

    python scripts/mcp_capabilities.py            # table
    python scripts/mcp_capabilities.py --json F   # also save descriptions + schemas
    python scripts/mcp_capabilities.py --discover "create a custom field"
                                                  # Headless 360 discover + describe (read-only)
"""

import argparse
import json
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.evaluate_demo_agent import development_token  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", default="http://127.0.0.1:8000")
    parser.add_argument("--json", type=Path, help="write the full catalog here")
    parser.add_argument("--discover", action="append", default=[], help="platform goal to look up")
    args = parser.parse_args()
    if args.backend not in {"http://127.0.0.1:8000", "http://localhost:8000"}:
        raise SystemExit("Only the local backend is supported.")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    with httpx.Client(
        base_url=args.backend,
        headers={"Authorization": "Bearer " + development_token()},
        timeout=120,
        trust_env=False,
    ) as http:
        for goal in args.discover:
            found = http.post(
                "/api/v1/agent/platform/discover", json={"query": goal, "describe": 5}
            )
            found.raise_for_status()
            print()
            print(f"== discover: {goal}")
            for op in found.json()["operations"]:
                print(f"  {op['id'][:70]:<72} score {op['score'] or 0:.2f}")
                if op["description"]:
                    print(f"      {op['description'][:160]}")
                for step in op["executable_steps"]:
                    print(f"      step: {step}")
                for ref in op["referenced_operations"]:
                    print(f"      operation: {ref}")
        if args.discover:
            return
        status = http.get("/api/v1/agent/status").json()
        catalog = http.get("/api/v1/agent/capabilities").json()
    print(f"mode {catalog['agent_mode']} · confirm writes {catalog['confirm_writes']}")
    for server in status.get("mcp_servers", []):
        print(
            f"server {server['server']:<24} role {server['role']:<11} {server['state']:<12}"
            f" discovered {server['discovered']:>3} allowed {server['allowed']:>3}"
            + (f" failure {server['failure']}" if server.get("failure") else "")
        )
    for warning in catalog.get("warnings", []):
        print("warning:", warning)
    print()
    print(f"{'SERVER':<24}{'TOOL':<30}{'STATUS':<9}{'RISK':<13}{'CAPABILITY':<22}REASON")
    for tool in catalog["tools"]:
        capability = f"{tool.get('category') or '-'}/{tool.get('operation') or '-'}"
        print(
            f"{tool['server']:<24}{tool['name'][:29]:<30}"
            f"{'ALLOWED' if tool['allowed'] else 'BLOCKED':<9}{tool.get('risk') or '-':<13}"
            f"{capability:<22}{tool['reason']}"
        )
    if args.json:
        args.json.write_text(json.dumps(catalog, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"\nfull catalog written to {args.json}")


if __name__ == "__main__":
    main()
