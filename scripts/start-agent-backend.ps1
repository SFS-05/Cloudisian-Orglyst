$ErrorActionPreference = "Stop"

function Test-AgentBackendHealth {
    try {
        $health = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:8000/health" -TimeoutSec 2
        return $health.status -eq "ok"
    }
    catch {
        return $false
    }
}

$backendDirectory = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\agent-backend"))
if (-not (Test-Path -LiteralPath (Join-Path $backendDirectory "pyproject.toml"))) {
    throw "Cannot find agent-backend/pyproject.toml relative to this script."
}

if (Test-AgentBackendHealth) {
    Write-Host "Salesforce AI Agent backend is already running at http://127.0.0.1:8000" -ForegroundColor Green
    Write-Host "Health check: http://127.0.0.1:8000/health"
    exit 0
}

Push-Location -LiteralPath $backendDirectory
try {
    Write-Host "Starting Salesforce AI Agent backend at http://127.0.0.1:8000 ..." -ForegroundColor Cyan
    Write-Host "This terminal stays occupied while the server runs. Use another terminal for the UI or evaluator."
    Write-Host "Once started, verify http://127.0.0.1:8000/health in a browser. Press Ctrl+C to stop."
    & uv run uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
    if ($LASTEXITCODE -ne 0) {
        if (Test-AgentBackendHealth) {
            Write-Host "Another Salesforce AI Agent backend is already running on port 8000." -ForegroundColor Yellow
            exit 0
        }
        throw "Backend startup failed with code $LASTEXITCODE. Confirm port 8000 is free and run this script again."
    }
}
finally {
    Pop-Location
}
