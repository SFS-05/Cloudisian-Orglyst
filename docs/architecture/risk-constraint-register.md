# Risk & Constraint Register

## Constraints (hard requirements)

| # | Constraint | Enforced by |
|---|---|---|
| C1 | Client-side only; no backend, no remote DB, no proxy | Architecture rule; repo has no server code |
| C2 | One Salesforce connection layer (`sfConn`) | Code review + lint; new code must not `fetch`/XHR Salesforce APIs directly |
| C3 | No duplicate auth implementation | `getSession` / `exchangeCodeForToken` are the only paths |
| C4 | No AI-created Salesforce facts | Phase 1 evidence model + Phase 5 guard rails |
| C5 | No bundler for runtime code | new modules added as ES modules, import-clean |
| C6 | MV3 CSP: extension pages use XHR/fetch to host_permissions only | existing `sfConn` transport |
| C7 | Keep all existing features working | regression gates per phase |
| C8 | API requests bounded & incremental | Phase 1 request planner |

## Risks

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | New module imported by a page fails because it references `chrome`/`localStorage` at import time (Node-test incompatibility) | High | Med | Keep shared intelligence core import-pure; browser globals behind injected adapters; Node tests stub globals |
| R2 | `apiVersion` captured at module load can be stale vs org | Med | Low | Read latest API version via request planner; existing `getLatestApiVersionFromOrg` reused where needed |
| R3 | Large flow XML parse on main thread freezes UI | High | High | Phase 1 worker/batching, Phase 2 incremental parsing, `initScrollTable`, chunked rendering; large-flow E2E gate |
| R4 | Org-wide "Likely Unused" scan burns API limits | Med | High | Request planner rate limiting, incremental scans, cached native deps, user-gated scope, progress UI |
| R5 | First IndexedDB use unbounded growth | Med | Med | Versioned stores, TTL + capped entries, storage map rules enforced in code |
| R6 | Missing access read as explicit denial | Med | High | Effective-permission computation only reports evidence-backed grants; missing = "no evidence", never "denied" |
| R7 | AI prompt injection via untrusted Salesforce content | Med | High | Phase 5: extracted evidence packages, system prompt stating Salesforce content is untrusted, deny fabrication, no direct actions |
| R8 | Token/secret leakage in new storage or messages | Low | High | No persistence of tokens beyond existing keys; filtered popup localStorage; new storage rules in storage-map |
| R9 | Message-passing attacks / XSS via Salesforce data rendered in React/HTML | Med | High | Always escape data; use React text nodes; never `dangerouslySetInnerHTML` on SF content; sanitize AI output |
| R10 | E2E-only regression coverage misses unit-level breakage | Med | Med | Add unit tests for pure logic; run Playwright mock suite per phase |
| R11 | "Unused" claims with unsupported certainty | Med | High | Classification states (`Referenced`/`Likely Used`/`Possibly Unused`/`Insufficient Evidence`) + limitations text + no direct delete UI |
| R12 | Real-org E2E flakiness / API dependence | Med | Low | Mocks are default; real-org tests optional |
| R13 | Duplication of composite/query-paging helpers grows further | Med | Med | Centralize in capability layer; lint/ownership notes |
| R14 | Modal/React 16 patterns diverge in new pages | Med | Low | Reuse components; follow `PageHeader`/`didUpdate`/`spinFor` conventions |
| R15 | AI provider adds secret requirement | Med | Med | Provider abstraction; secrets only in user-configured settings (extension localStorage), never embedded; external provider calls must route through explicit user consent |
| R16 | Salesforce API error/rate-limit semantics not handled in planner | Med | Med | Error normalization + retry/backoff + `sfConn`-based failures mapped to categories: auth/session, permission, rate-limit, timeout, network, partial |

## Gate checklist per phase

- [ ] Existing Playwright (mock) suite green for affected features
- [ ] `sfConn` untouched in behavior; no duplicated connector in new code
- [ ] New shared services have unit tests runnable in Node
- [ ] No new top-level storage of Salesforce records
- [ ] Documentation updated to reflect reality (this register)