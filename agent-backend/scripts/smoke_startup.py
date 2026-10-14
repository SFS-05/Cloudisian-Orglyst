"""Start a real loopback Uvicorn process and check health; no external services."""

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def main() -> None:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    environment = {key: value for key, value in os.environ.items() if not key.startswith("AGENT_")}
    environment.update(AGENT_AUTH_MODE="disabled", AGENT_LLM_PROVIDER="disabled")
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    command = [
        sys.executable,
        "-m",
        "uvicorn",
        "app.main:create_app",
        "--factory",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--no-access-log",
        "--no-proxy-headers",
    ]
    # A temporary working directory prevents accidental loading of a developer's .env.
    environment["PYTHONPATH"] = str(Path(__file__).resolve().parents[1])
    import tempfile

    with (
        tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as working,
        subprocess.Popen(
            command,
            cwd=working,
            env=environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        ) as process,
    ):
        try:
            deadline = time.monotonic() + 20
            while True:
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/health", timeout=1
                    ) as response:
                        assert json.load(response)["status"] == "ok"
                    break
                except (urllib.error.URLError, TimeoutError):
                    if time.monotonic() >= deadline or process.poll() is not None:
                        raise RuntimeError("Uvicorn did not become healthy") from None
                    time.sleep(0.1)
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/ready", timeout=2) as response:
                assert json.load(response)["status"] == "ready"
            print("PASS: real Uvicorn startup; /health 200; /ready 200; optional services disabled")
        finally:
            if sys.platform == "win32":
                # Venv launchers may spawn a child interpreter; terminate only our owned tree.
                subprocess.run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    check=True,
                    capture_output=True,
                    creationflags=flags,
                )
            else:
                process.terminate()
            process.wait(timeout=5)


if __name__ == "__main__":
    main()
