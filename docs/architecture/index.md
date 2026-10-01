# Architecture — Developer Intelligence Workbench

This section documents the architecture of **Salesforce Inspector Reloaded** with a focus on the
planned **Developer Intelligence Workbench** features:

1. **Flow Intelligence** (upgrade of the existing Flow Scanner)
2. **Permission Analysis**
3. **Likely Unused** (evidence-driven metadata analysis)
4. **Contextual AI Explain**
5. **Metadata 360** (component-centered orchestration across the workbench)

The opt-in AI Agent demo uses a separate FastAPI backend and Salesforce Hosted MCP.
The browser-only rule below describes the existing Inspector Intelligence features,
not the AI Agent. See [the demo architecture](../architecture.md).

## Non-negotiable architecture

- **Client-side only.** No backend server, no remote database, no server-side LLM proxy.
- The browser extension keeps talking directly to Salesforce with the user's authorized session.
- **One Salesforce connection layer**: `sfConn` in `addon/inspector.js`. All new features route all
  Salesforce communication through it.
- **One shared intelligence core** with a unified component / relationship / evidence model.
- **Deterministic analysis before AI.** AI may explain or summarize *verified* context, never create facts.

### Data-flow rule

```
USER/UI
→ FEATURE SERVICES
→ SHARED INTELLIGENCE CORE
→ SALESFORCE CAPABILITY LAYER
→ EXISTING sfConn
→ SALESFORCE
```

## Documents

| Document | Content |
|---|---|
| [Architecture baseline](architecture-baseline.md) | Repository layout, connector, sessions, existing tools, duplicated logic, reusable code, risks |
| [Phase 1 — Shared Foundation](phase1-foundation.md) | The implemented shared intelligence core: capability layer, models, planner, cache, storage, error categories, tests |
| [Feature dependency map](feature-dependency-map.md) | How the four target features reuse existing modules |
| [Salesforce API capability map](salesforce-api-capability-map.md) | Every Salesforce API / endpoint the extension already uses |
| [Storage map](storage-map.md) | Every localStorage / sessionStorage / storage.local key |
| [UI integration map](ui-integration-map.md) | Pages, popup, injected buttons, navigation, shared UI components |
| [Risk & constraint register](risk-constraint-register.md) | Constraints, risks and mitigations for the workbench |
| [Contextual AI Explain](../contextual-ai.md) | Salesforce-native provider setup, evidence contract, security controls, UI entry points, and failure behavior |
| [Metadata 360](../metadata-360.md) | Component search, cross-feature orchestration, evidence semantics, supported scope, performance bounds, and verification |
| [Advanced Local Intelligence and AI Agent Roadmap](advanced-local-intelligence-roadmap.md) | Production roadmap for the local metadata graph, change simulation, governance tools, and a later optional backend agent |

## Phase plan (gate-driven)

| Phase | Scope | Gate |
|---|---|---|
| 0 | Repository & architecture baseline (no code change) | ✅ Completed — see `architecture-baseline.md` |
| 1 | Shared intelligence foundation (capability layer, canonical component model, relationship model, evidence model, request planner, local storage, cache strategy) | ✅ Implemented — see `phase1-foundation.md` (test execution limitation reported in phase report) |
| 2 | Flow Intelligence (upgrade existing Flow Scanner) | Flow pipeline works, parser safe, references tested |
| 3 | Permission Analysis | Assignment/source correctness, traceable effective permissions |
| 4 | Likely Unused | False-positive-safe, evidence shown, incremental |
| 5 | Contextual AI Explain | Optional, evidence-based, no secrets, graceful degradation |
| 6 | Unified UX | Component-centered, no isolated mini-apps |
| 7 | Production hardening | Regression, performance, security, error handling |
