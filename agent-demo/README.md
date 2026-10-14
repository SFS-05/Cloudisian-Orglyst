# Salesforce Inspector AI — standalone demo

This Vite/React app is the local browser UI for the existing Salesforce AI Agent backend. It has no direct Salesforce or Ollama integration; all calls use the backend's public authenticated API.

```powershell
npm install
npm run dev
```

Open `http://localhost:5173`, enter the backend's explicit development token, connect Salesforce, and ask a read-only question. Set `VITE_AGENT_API_BASE_URL` only when the backend uses a different loopback port.

```powershell
npm test
npm run build
```

Full OAuth, MCP, backend, security, evaluation, and troubleshooting instructions are in [docs/agent-demo.md](../docs/agent-demo.md).
