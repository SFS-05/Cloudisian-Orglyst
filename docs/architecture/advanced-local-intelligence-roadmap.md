# Advanced Local Intelligence and AI Agent Roadmap

Status: **proposed production roadmap**  
Prepared: **September 11, 2026**  
Scope: Salesforce Inspector Reloaded, local-first intelligence features, and a later optional AI backend.

## 1. Executive decision

The strongest product direction is a **Local Salesforce Change Intelligence Workbench**.

It should help an administrator or developer answer three questions:

1. **Understand** - What is this component, how does it work, and what is connected to it?
2. **Change safely** - What can break if I change, deactivate, deploy, or delete it?
3. **Prove the answer** - Which Salesforce response, metadata element, runtime observation, or local snapshot supports each conclusion?

This is inspired by the useful category that products such as Sweep occupy, but it should not attempt to copy a hosted collaborative platform inside a browser extension. Sweep currently promotes continuously ingested metadata, dependency maps, impact analysis, documentation, permissions, monitoring, visual workspaces, and metadata agents. The extension's defensible alternative is:

> **Private, evidence-first Salesforce intelligence that runs beside the org, uses the current authenticated session, and keeps analysis local by default.**

The extension already has most of the correct foundation:

- one authenticated Salesforce connector (`sfConn`);
- a Salesforce capability layer and bounded request planner;
- canonical component, relationship, and evidence models;
- bounded IndexedDB storage;
- Flow Intelligence, Dependencies Explorer, Permission Analysis, Likely Unused Metadata, and Metadata 360;
- an optional evidence-first Contextual AI provider.

The next investment should therefore be a **shared local metadata graph**, followed by change simulation and production-readiness tools. New isolated scanners should be avoided.

## 2. Product principles

### 2.1 Non-negotiable principles

1. **Local-first, not offline-only.** Salesforce remains the live source. The extension retrieves authorized metadata and analyzes it locally.
2. **One Salesforce session path.** All Salesforce traffic continues through `sfConn` and the capability layer.
3. **Evidence before conclusions.** Every finding links to its source, retrieval time, confidence, and limitations.
4. **Read-only by default.** A separate, explicit workflow is required for deployment, mutation, deactivation, or deletion.
5. **Unknown is a valid result.** Protected managed metadata, unavailable APIs, incomplete permissions, and missing runtime evidence must never be converted to false certainty.
6. **Progressive analysis.** Show cached inventory quickly, refresh lightweight evidence next, and retrieve expensive metadata only for selected or high-risk components.
7. **Org isolation.** Every cache key and analysis artifact is partitioned by Salesforce organization and host.
8. **No record-data warehouse.** Business records remain in memory unless the user explicitly exports them.
9. **Explainable AI only.** AI can interpret verified context; it cannot become the source of Salesforce facts.
10. **Accessible, consistent UX.** Use the shared authenticated header, consistent terminology, keyboard navigation, virtualized long lists, cancellation, and safe failure states.

### 2.2 What the extension should not become

- A hidden server-side Salesforce integration.
- A source-control replacement.
- A fully autonomous deployment bot.
- A claim that absence of references proves metadata is unused.
- A complete sharing-calculation engine; Salesforce record access can depend on sharing rules, groups, territories, manual sharing, restriction rules, and runtime context.
- A clone of a multi-user SaaS collaboration suite. Comments, approval chains, long-term organization history, and continuous monitoring require a backend or a deliberate export/import workflow.

## 3. Proposed feature portfolio

Priority meanings:

- **P0** - builds the shared platform or delivers the central product promise.
- **P1** - high-value capability built on P0.
- **P2** - valuable after the graph and change model are stable.
- **Later** - requires a backend, continuous service, or materially broader permissions.

| Feature | Primary users | User outcome | Local feasibility | Main Salesforce sources | Priority |
|---|---|---|---|---|---|
| Unified Metadata Graph 2.0 | All | Search and navigate an org as one connected system | Excellent | Tooling, Metadata, REST describe, existing parsers | P0 |
| Change Impact Simulator | Admin, developer | Preview upstream/downstream consequences before changing metadata | Excellent | Local graph plus targeted Salesforce refresh | P0 |
| Automation Collision Analyzer | Admin, developer | See overlapping flows, triggers, validation, workflow, and order risks | High | Flow metadata, Apex trigger metadata/body, validation/workflow metadata | P0 |
| Security Exposure Explorer | Admin, security | Find excessive, indirect, or unexplained access grants | High | Permission assignments, groups, object/field/system permissions | P0 |
| Deployment Readiness Workbench | Developer, release manager | Build a package, identify missing dependencies, validate, and explain failures | High | Metadata retrieve/deploy/check status, local graph | P1 |
| Apex Test Intelligence | Developer | Map classes to tests, coverage gaps, failures, and impacted test selection | High | Tooling Apex test and coverage objects | P1 |
| Org Change Timeline | Admin, developer | Understand what changed locally between observations and who changed setup | High with limits | Local snapshots, `SourceMember` where available, `SetupAuditTrail` | P1 |
| Data Quality and Schema Health | Admin, analyst | Identify empty, duplicate-purpose, stale, risky, or poorly governed fields | Medium-high | Describe, aggregate SOQL, field metadata, dependency evidence | P1 |
| UI Surface and Adoption Map | Admin | See where fields/actions/components appear and whether they are reachable | High | Layout, FlexiPage, Lightning component, record type metadata | P1 |
| Integration Surface Map | Developer, architect | Inventory API-facing objects, credentials, events, and integration entry points | Medium-high | Named/External Credentials metadata, event definitions, Apex callout evidence | P1 |
| User Action Troubleshooter | User, support, admin | Explain why a user cannot see, edit, save, or run a configured action | Medium-high | User permissions, describe/UI API, layouts, validation and automation evidence | P1 |
| SOQL Performance Lab | Developer, admin | Explain query cost, selectivity, access, and safer alternatives | High | Query plan, describe, limits, aggregate evidence | P1 |
| Package and Uninstall Planner | Admin, ISV | Explain namespace footprint and blockers before package removal | High | Installed package inventory, dependency graph, local parsers | P2 |
| Local Multi-Org Comparator | Release manager | Compare two exported snapshots without sending either org to a service | High | Signed local snapshot files | P2 |
| Living Documentation Pack | Admin, architect | Export evidence-linked technical and business documentation | Excellent | Graph, findings, user annotations | P2 |
| Troubleshooting Workspace | Support, developer | Correlate recent changes, logs, flows, permissions, and limits around an incident | Medium | Debug logs, Event Monitor, audit evidence, graph | P2 |
| Governance Policy Packs | Architect, security | Run versioned local rules against metadata and permissions | Excellent | Local graph and evidence | P2 |
| Continuous monitoring and team workflow | Team | Shared history, scheduled scans, alerts, approvals, and collaboration | Requires service | Backend scheduler, database, notification connectors | Later |
| AI metadata agent | All | Ask, investigate, plan, and validate through governed tools | Hybrid | Local tool broker plus optional backend reasoning | Later |

## 4. P0 feature specifications

### 4.1 Unified Metadata Graph 2.0

This is the platform feature that makes every later feature cheaper and more consistent.

#### User experience

- A universal search box for label, API name, Salesforce ID, type, namespace, object, and owner.
- A component profile with Overview, Used By, Depends On, Automation, Access, Changes, Findings, and Source tabs.
- An interactive graph with list/tree alternatives for accessibility and large result sets.
- Filters for managed/unmanaged, active/inactive, relationship source, confidence, and freshness.
- A visible legend that distinguishes Salesforce-reported, statically parsed, derived, runtime, permission, and user-entered relationships.
- Every node shows source freshness and incomplete-evidence warnings.

#### Engineering design

- Extend the existing `Component`, `Relationship`, and `Evidence` models; do not create feature-specific identities.
- Add parser adapters for Flow XML, Apex tokens, formulas, validation rules, layouts, FlexiPages, permission metadata, reports, dashboards, email templates, custom labels, and event metadata.
- Merge duplicate relationships by stable source/target/type keys while retaining multiple evidence records.
- Maintain forward and reverse indexes in IndexedDB.
- Compute graph traversal, strongly connected components, centrality hints, and reachability locally in a Web Worker.
- Treat `MetadataComponentDependency` as one evidence source, not a complete dependency truth. Salesforce documents the Dependency API through the Tooling API, while metadata bodies and local parsers can expose additional relationships.

#### Acceptance criteria

- Search returns cached results without a Salesforce call when the cache is fresh.
- A forced refresh states exactly which collectors succeeded, failed, or were unavailable.
- Every displayed edge opens an evidence drawer.
- Protected or unsupported metadata is labeled `Inventory only` or `Unknown`, never silently omitted.
- A 10,000-component synthetic graph remains searchable and navigable without blocking the main thread.

### 4.2 Change Impact Simulator

#### User experience

The user selects a component and a proposed action:

- rename;
- change field type;
- make field required;
- deactivate Flow or validation rule;
- remove picklist value;
- change permission;
- delete component;
- deploy a selected package.

The simulator produces:

1. **Direct impact** - verified immediate consumers.
2. **Transitive impact** - downstream paths with depth and confidence.
3. **Behavior impact** - automations, permissions, UI surfaces, reports, or integrations potentially affected.
4. **Test impact** - Apex tests and deterministic checks to run.
5. **Unknowns** - protected packages, dynamic references, external integrations, runtime-only behavior, or stale evidence.
6. **Change checklist** - backup, validation, tests, deployment order, and rollback steps.

#### Safety model

- Simulation never mutates Salesforce.
- Risk is a transparent score composed from configurable factors, not an AI opinion.
- Each factor links to evidence and its weight.
- A missing edge reduces confidence; it never proves safety.
- For a deployment action, generate `package.xml` and an optional validation artifact before enabling any real deployment action.

### 4.3 Automation Collision Analyzer

#### Problems it should detect

- Multiple record-triggered flows and Apex triggers on the same object/event.
- Overlapping entry criteria that can be proven or conservatively flagged.
- Multiple writers to the same field.
- Read-after-write and write-after-write paths.
- Potential recursive update paths.
- DML or queries inside loops.
- Unreachable Flow elements and unused resources.
- A Flow invoking Apex that writes back to the triggering object.
- Conflicting defaulting, validation, assignment, and routing logic.
- Inactive or older Flow versions that still create maintenance noise.

#### Required honesty

The extension can model configured automation and known order-of-execution relationships. It cannot guarantee runtime order when criteria, asynchronous work, dynamic Apex, managed packages, or external integrations are opaque. Findings must use `Confirmed`, `Potential`, and `Unknown` rather than `Safe` and `Broken`.

### 4.4 Security Exposure Explorer

Build on Permission Analysis rather than replacing it.

#### New views

- **User access passport** - profile, permission sets, permission-set groups, muting, licenses, object/field/system grants, Apex/class/page access, custom permissions, and expiration where exposed.
- **Who can access this?** - inverse lookup for object, field, class, Flow, custom permission, and system permission.
- **Privilege findings** - powerful system permissions, broad object access, unexpected combinations, dormant/inactive assignees, and access with no approved policy match.
- **Source trace** - User -> Assignment -> Group/Permission Set/Profile -> Grant -> target.
- **Compare users** - explain the exact grant differences between two users.
- **Access review export** - evidence-linked CSV/JSON generated only on explicit request.

#### Boundary

Object/field/system grants can be derived from the Salesforce permission data model. Effective record visibility must be labeled separately because CRUD/FLS is not the same as row-level sharing. Salesforce's permission model includes profiles, permission sets, assignments, groups, muting permission sets, object permissions, and field permissions; the graph must preserve these intermediate entities rather than flattening them prematurely.

## 5. P1 feature specifications

### 5.1 Deployment Readiness Workbench

- Add components manually or from an impact result.
- Expand required dependencies from the local graph and explain each inclusion.
- Detect missing, deleted, protected, or unsupported components.
- Order deployable groups and show circular relationships.
- Generate `package.xml`, destructive manifests, and a human-readable change summary.
- Offer **Validate Only** first and poll deployment status through the existing Metadata API implementation.
- Parse component failures, test failures, and coverage errors into linked results.
- Preserve the raw Salesforce response behind Technical details.
- Never enable quick deploy or destructive deployment without an explicit confirmation and a verified validation identifier.

Salesforce documents validate-only deployment as a non-committing verification step and supports quick deployment from a successful validation. Metadata deployments are asynchronous, and current platform limits must be respected rather than hardcoded permanently.

### 5.2 Apex Test Intelligence

- Class/trigger inventory with aggregate coverage and last test evidence.
- Coverage heat map at class and line level.
- Test-to-class and class-to-test relationships.
- Impact-based test recommendations from static references plus prior coverage.
- Async test execution progress and failure grouping.
- Flaky-test hints based only on locally observed repeated runs.
- Callout, queueable, batch, schedulable, future, platform-event, and invocable entry-point classification.
- Complexity and maintainability rules with configurable thresholds.

Salesforce exposes aggregate class/trigger coverage through Tooling API objects such as `ApexCodeCoverageAggregate`; access and freshness limitations must be shown.

### 5.3 Org Change Timeline

- Save compact local snapshots of canonical components and relationship hashes.
- Show added, modified, removed, activated, and deactivated components between observations.
- Enrich with Setup Audit Trail when the authenticated user can access it.
- Use `SourceMember` only where Salesforce source tracking supports the metadata type and org.
- Link each changed component to its impact analysis.
- Provide snapshot export/import with schema version, org identity, creation time, and checksum.

This is an **observation history**, not continuous org history. If the browser was closed or no scan occurred, the extension must say that the interval is unobserved.

### 5.4 Data Quality and Schema Health

- Custom-object and custom-field coverage in the existing unused-metadata inventory.
- Population-rate estimates using aggregate queries, not downloaded records.
- Null/default-value concentration, distinct-value counts where queryable, and picklist drift.
- Duplicate-purpose suggestions based on labels/types/references, labeled as suggestions.
- Missing descriptions/help text/owners/data classification.
- Formula and validation complexity.
- Fields not present on relevant layouts or permission sets.
- Requiredness conflicts between schema, layouts, flows, and validation rules.
- Large data volume warnings from aggregate evidence and object limits.

All queries must honor the current user's access. Raw record values are not persisted.

### 5.5 UI Surface and Adoption Map

- Map fields, actions, related lists, components, and record types to Layout and FlexiPage surfaces.
- Explain which app/profile/record-type path exposes each surface when evidence is available.
- Identify fields configured in automation but absent from primary user surfaces.
- Identify layout clutter candidates using evidence, never automatic deletion advice.

### 5.6 Integration Surface Map

- Inventory named credentials and external credentials without exposing credential secrets.
- Map Apex callout endpoints that can be extracted statically.
- Map platform events, change data capture selections, outbound messages, email services, and connected-app metadata where authorized.
- Identify data-entry and data-exit points around an object or field.
- Mark dynamic endpoints, runtime-generated SOQL, external middleware, and managed code as unknown.

### 5.7 User Action Troubleshooter

This is the primary feature for Salesforce users and support teams. It should start with a plain-language problem rather than a metadata type:

- Why can this user not see or edit this field?
- Why is an action or tab missing?
- Why did this record fail to save?
- Which validation or automation might produce this error?
- Which administrator should review the problem and what evidence should they receive?

The extension can combine the selected user, object/field permission trace, describe/UI metadata, page/layout placement, record type, configured validation, and automation relationships. It should produce a short answer, an expandable evidence trace, and a redacted support packet.

Important boundaries:

- A permission grant does not prove row-level access to a particular record.
- A configured validation or Flow path does not prove it ran without runtime evidence.
- Record values used for a one-time check remain in memory and are excluded from snapshots and AI context by default.
- The tool must never encourage an administrator to grant broad permissions as the first fix.

### 5.8 SOQL Performance Lab

- Reuse Data Export query editing, autocomplete, and query-plan support.
- Explain query-plan cost, cardinality, leading operation, and available index evidence.
- Detect common anti-patterns such as unbounded queries, nonselective filters, unnecessary relationship traversal, and avoidable field retrieval.
- Show field accessibility and queryability for the current user before execution.
- Estimate result shape with safe aggregate queries when appropriate.
- Compare alternative queries locally without automatically executing expensive variants.
- Link queried objects and fields into Metadata 360 and the dependency graph.
- Export a reproducible performance report containing the query, plan, timestamps, limits, and stated unknowns, but never the returned business records unless explicitly requested.

## 6. P2 feature specifications

### 6.1 Package and Uninstall Planner

- Inventory installed namespaces and their visible components.
- Separate managed, unmanaged, unlocked, and standard metadata.
- Trace subscriber-created dependencies on package components.
- Produce an uninstall-blocker report and pre-uninstall checklist.
- Never claim a package can be uninstalled solely because no visible dependency was found.

### 6.2 Local Multi-Org Comparator

Start without a backend:

1. Export a signed, versioned metadata snapshot from Org A.
2. Open Org B and import Org A's snapshot locally.
3. Compare canonical identities, normalized metadata hashes, relationships, permissions, and findings.
4. Generate a deployment candidate but do not automatically deploy.

The snapshot must exclude access tokens, cookies, raw business records, and any field configured as sensitive. Cross-org identity matching must account for different Salesforce IDs and rely primarily on type, namespace, and full API name.

### 6.3 Living Documentation Pack

- Generate Markdown/HTML/JSON documentation from the local graph.
- Include diagrams, component purpose, inputs/outputs, dependencies, permissions, risks, evidence, freshness, and unknowns.
- Let users add local annotations/tags with clear `User supplied` provenance.
- Export documentation; do not silently upload it.
- Allow deterministic templates for technical, admin, security-review, and release-review audiences.

### 6.4 Troubleshooting Workspace

- Start with an object, user, record ID, Flow, Apex error, or log.
- Correlate recent local changes, active automation, access, limits, and logs.
- Build a timestamped incident evidence bundle.
- Offer deterministic hypotheses and recommended checks.
- Add AI explanation later, using the same bounded evidence bundle.

### 6.5 Governance Policy Packs

- JSON-defined local rules with schema version and severity.
- Rules for naming, descriptions, inactive automation, Flow/Apex patterns, permissions, API versions, ownership, and deployment readiness.
- Rule exceptions require reason, author, and expiry.
- Built-in rules are versioned and unit-tested.
- Imported rule packs are treated as untrusted data and cannot execute JavaScript.

## 7. Production system design

### 7.1 Target client-side architecture

```mermaid
flowchart TB
    UI[Shared Workbench UI] --> APP[Feature application services]
    APP --> GRAPH[Local metadata graph service]
    APP --> FIND[Finding and change simulation engine]
    GRAPH --> MODELS[Component / Relationship / Evidence models]
    FIND --> MODELS
    APP --> PLAN[Request planner]
    PLAN --> CAP[Salesforce capability layer]
    CAP --> CONN[Existing sfConn]
    CONN --> SF[Salesforce REST / Tooling / Metadata / SOAP APIs]
    GRAPH --> IDB[(Bounded IndexedDB)]
    APP --> WORKER[Web Workers: parsing and graph algorithms]
    WORKER --> GRAPH
```

### 7.2 New canonical records

Keep the existing models and add these import-pure records:

| Record | Purpose | Required fields |
|---|---|---|
| `Snapshot` | One local observation of an org scope | org key, scope, started/completed time, collector statuses, schema version |
| `Finding` | Deterministic result | rule ID/version, subject, severity, confidence, evidence IDs, limitations |
| `ChangeProposal` | Non-mutating description of a proposed change | subject, action, before/after summary, author/time |
| `ImpactPath` | One explained path from change to affected target | ordered relationship IDs, confidence, unknown boundaries |
| `AnalysisRun` | Reproducible execution record | feature/version, inputs, snapshot IDs, status, metrics |
| `UserAnnotation` | Explicit local user context | subject, text/tags, author label, timestamp, provenance |

Every schema needs:

- an explicit version;
- JSON-safe data;
- stable identifiers independent of Salesforce record IDs where possible;
- bounded size and retention;
- migration tests;
- org/host partition keys.

### 7.3 Collector architecture

Each metadata source becomes a collector with the same contract:

```text
capabilityCheck(context)
plan(scope, cacheState)
collect(requestPlan, signal, onProgress)
normalize(rawResponse)
emit({components, relationships, evidence, warnings, metrics})
```

Collector rules:

- no collector calls `fetch` or builds authentication independently;
- collectors may fail independently;
- pagination is centralized;
- responses are normalized before persistence;
- raw XML/body retention is opt-in and bounded;
- cancellation stops scheduling new requests;
- destructive calls are not collectors and live behind a separate command boundary.

### 7.4 Progressive scan pipeline

```mermaid
sequenceDiagram
    participant U as User
    participant UI as Workbench UI
    participant DB as Local graph/cache
    participant P as Request planner
    participant SF as Salesforce
    participant W as Worker

    U->>UI: Open component or start scan
    UI->>DB: Load fresh local summary
    DB-->>UI: Immediate cached inventory + timestamp
    UI->>P: Request lightweight refresh
    P->>SF: Bounded inventory/dependency calls
    SF-->>P: Authorized Salesforce responses
    P-->>W: Normalized batches
    W-->>DB: Components, edges, evidence, findings
    DB-->>UI: Incremental results and coverage status
    U->>UI: Request deep analysis
    UI->>P: Retrieve selected metadata bodies only
```

### 7.5 Performance budgets

These are engineering targets, not promises about Salesforce response time:

| Interaction | Target |
|---|---|
| Page shell and cached summary | usable within 1 second on a normal workstation |
| Search over 10,000 cached components | results within 100 ms after debounce |
| Cancel feedback | UI acknowledges within 100 ms and schedules no new work |
| Main-thread task | avoid tasks longer than 50 ms; parse large bodies in a worker |
| IndexedDB | bounded per org, with visible storage usage and Clear local data |
| Network concurrency | default 4, adjustable only through tested planner policy |
| Salesforce limits | display observed consumption and stop before configured budget |

Large-org testing should include at least 1k, 10k, and 50k component fixtures, deep dependency chains, cycles, protected metadata, partial API access, and slow/throttled responses.

### 7.6 Security and privacy controls

- Never copy session IDs, access tokens, refresh tokens, PKCE verifiers, or cookies into the graph, exports, logs, AI context, or error details.
- Keep the existing extension CSP; never use `eval`, remote scripts, or provider-rendered HTML.
- Render Salesforce metadata and AI output as inert text.
- Sanitize ZIP/XML/JSON imports and impose file/count/depth limits.
- Prevent ZIP path traversal and XML entity expansion.
- Redact credential-like keys and values from evidence.
- Partition caches by stable org context and verify the current session before using them.
- Read-only functionality must degrade independently when a collector lacks permission.
- Any write command requires preview, permission check, explicit confirmation, audit entry, and recoverability guidance.
- Destructive manifests require typed confirmation and a generated backup/retrieve plan.
- Exports include a sensitivity notice and exclude record data by default.

## 8. Delivery plan

### Phase A - Platform hardening (2-3 sprints)

- Consolidate every new collector behind the capability layer.
- Add schema versioning and migrations to the intelligence IndexedDB.
- Add Web Worker infrastructure and cancel/progress protocol.
- Add graph repository, forward/reverse indexes, and evidence deduplication.
- Add shared scan coverage and freshness UI.

**Gate:** no new direct Salesforce client, bounded storage, cancellation tests, org-isolation tests, and synthetic 10k graph performance tests.

### Phase B - Metadata Graph workspace (3-4 sprints)

- Universal metadata search.
- Component 360 profile backed by the common graph.
- Used By / Depends On graph and accessible tree/table alternatives.
- Collector diagnostics and relationship evidence drawer.
- Snapshot export/import v1.

**Gate:** every edge is explainable; partial-source failures do not fail the workspace.

### Phase C - Change intelligence (3-4 sprints)

- Change proposal model.
- Impact paths and transparent scoring.
- Automation collision rules.
- Test recommendations.
- Rollback and verification checklist generator.

**Gate:** deterministic golden fixtures, cycle handling, protected metadata behavior, and zero mutation during simulation.

### Phase D - Release and developer intelligence (3-4 sprints)

- Deployment Readiness Workbench.
- Apex coverage/test map.
- Validation-only integration and failure explanation.
- Package and destructive manifest generation.

**Gate:** writes disabled by default, validation tested, deployment responses preserved, and confirmation/security tests complete.

### Phase E - Governance and administration (3-4 sprints)

- Security Exposure Explorer.
- Data Quality and Schema Health.
- UI Surface Map.
- Governance policy packs.

**Gate:** FLS/CRUD semantics validated against real orgs; row-level visibility is never inferred from CRUD/FLS alone.

### Phase F - History, compare, and documentation (2-3 sprints)

- Org Change Timeline.
- Local multi-org snapshot comparison.
- Living Documentation export.
- Troubleshooting evidence bundles.

**Gate:** snapshot schema migration, checksum, import hardening, and explicit observation-gap behavior.

## 9. Later AI agent with backend

The AI agent should be added only after the deterministic graph, evidence, and change models are production-ready.

### 9.1 Recommended architecture: remote reasoning, local Salesforce execution

The recommended first backend design does **not** send the Salesforce session token to the backend.

```mermaid
flowchart LR
    USER[User] --> EXT[Browser extension]
    EXT --> PACK[Evidence packager + redactor]
    PACK --> API[AI backend API gateway]
    API --> AGENT[Agent orchestrator]
    AGENT --> POLICY[Policy and tool registry]
    AGENT --> LLM[LLM provider router]
    POLICY --> CALL[Proposed tool call]
    CALL --> EXT
    EXT --> CONSENT[Local consent and policy check]
    CONSENT --> SFCONN[Existing sfConn]
    SFCONN --> SALESFORCE[Salesforce]
    SALESFORCE --> EXT
    EXT --> PACK
    AGENT --> AUDIT[(Tenant-scoped audit store)]
```

Benefits:

- the backend never becomes a Salesforce credential vault in the first agent release;
- Salesforce calls run with the currently authenticated user's permissions;
- the extension can show and approve every tool call;
- deterministic local services remain reusable when AI is unavailable;
- less customer metadata needs to leave the browser.

Tradeoff: the browser must remain open while an investigation runs. Scheduled monitoring and unattended jobs require a later server-side Salesforce connection.

### 9.2 Agent modes

| Mode | Behavior | Write access |
|---|---|---|
| Explain | Summarize selected verified evidence and answer bounded questions | None |
| Investigate | Request additional allowlisted read-only tools through the extension | None |
| Plan | Produce a change proposal, impact report, package plan, tests, and rollback steps | None |
| Validate | Ask the extension to run deterministic checks or Metadata API validation | Explicit per-run approval |
| Act | Execute a reviewed deployment or configuration change | Later; step-up authentication and per-action approval |

Do not start with Act mode.

### 9.3 Initial allowlisted tools

All tools return structured evidence and limitations, not prose.

| Tool | Execution location | Risk |
|---|---|---|
| `search_components` | Local graph | Low |
| `get_component_profile` | Local graph | Low |
| `get_dependency_paths` | Local graph | Low |
| `get_flow_analysis` | Local deterministic service | Low |
| `get_permission_trace` | Local deterministic service | Sensitive read |
| `get_change_history` | Local snapshots/audit evidence | Sensitive read |
| `refresh_component_evidence` | Extension -> Salesforce | Read, consumes API |
| `simulate_change` | Local change engine | Low |
| `build_deployment_plan` | Local | Low |
| `validate_deployment` | Extension -> Salesforce | High-cost, no commit |
| `deploy_change` | Extension or server connection | Destructive/high; later only |

Never provide a generic `execute_soql`, `call_rest_url`, `run_apex`, or `deploy_xml` tool to the model. Generic tools make scope enforcement and review unreliable.

### 9.4 Backend services

1. **API gateway** - HTTPS, request-size limits, origin/extension allowlist, rate limits, abuse protection.
2. **Identity service** - backend account identity separate from the Salesforce browser session; short-lived access tokens and refresh rotation.
3. **Agent orchestrator** - bounded steps, time, tokens, tool calls, and retries.
4. **Policy engine** - tenant policy, tool allowlist, argument schema validation, data classification, approval requirements.
5. **Provider router** - provider abstraction, model allowlist, timeout/cost budget, no provider fallback that changes data residency silently.
6. **Job/stream service** - resumable run state and server-sent events or WebSocket streaming.
7. **Audit service** - immutable run, prompt-template version, tool, approval, and result-hash records.
8. **Tenant database** - encrypted and tenant-partitioned; stores accounts, policies, agent runs, approvals, and compact evidence hashes.
9. **Optional vector index** - only for explicitly uploaded/sanitized documentation; never index Salesforce tokens or raw record exports.
10. **Key management** - managed KMS, key rotation, envelope encryption, and separated production credentials.

### 9.5 When server-side Salesforce OAuth becomes necessary

Add a dedicated Salesforce Connected App and server-side token vault only for:

- scheduled scans while the browser is closed;
- alerts and continuous monitoring;
- multi-user shared workspaces;
- server-side deployment pipelines;
- cross-org automated comparison.

Requirements:

- Authorization Code with PKCE where applicable;
- least-privilege scopes and read-only connection by default;
- encrypted refresh tokens in a secrets vault, never application logs or the main database in plaintext;
- organization and user binding on every job;
- revocation and disconnect workflow;
- tenant isolation tests;
- per-tool permission enforcement in addition to OAuth scopes;
- an explicit data processing, retention, residency, and deletion policy.

### 9.6 Agent request lifecycle

1. User selects a component, finding, incident, or proposed change.
2. Extension creates a bounded evidence manifest containing IDs, summaries, freshness, confidence, and limitations.
3. Redactor removes secrets, raw state, unsupported fields, and oversized text.
4. Backend classifies the request and chooses an agent mode.
5. Model may propose an allowlisted tool call.
6. Policy engine validates arguments and returns the proposal to the extension.
7. Extension shows meaningful consent for sensitive or Salesforce-consuming reads.
8. Extension executes through existing services and `sfConn`.
9. Structured results return to the backend with provenance.
10. Final answer is validated locally: cited evidence IDs must exist; unsupported claims are separated.
11. User can export the answer and evidence; persistence is opt-in.

### 9.7 Prompt-injection and data-exfiltration defenses

Salesforce labels, descriptions, Flow text, Apex comments, documentation, and record values are untrusted input.

- Separate instructions from evidence with a typed JSON envelope.
- Never let retrieved content define tools, policies, URLs, or recipients.
- Validate every tool call against a fixed JSON schema.
- Reject tool arguments containing cross-org identifiers not present in the run context.
- Require evidence citations for confirmed claims.
- Cap traversal depth, result count, context bytes, steps, time, and cost.
- Do not render model HTML or execute model code.
- Red-team indirect prompt injection, malicious metadata names/descriptions, oversized graphs, and cross-tenant retrieval.
- Provide a visible `AI-generated` label, model/provider, evidence coverage, and unknowns.

### 9.8 AI evaluation gates

The agent is not production-ready until it passes:

- deterministic answer tests over versioned Salesforce fixtures;
- evidence citation precision and recall targets;
- unsupported-claim rate target;
- permission and tenant-isolation tests;
- prompt-injection and data-exfiltration tests;
- tool-selection and argument-validation tests;
- cancellation, timeout, rate-limit, and provider-outage tests;
- human review for admin, developer, security, and release scenarios;
- cost and latency budgets per mode;
- zero unapproved write operations.

## 10. Suggested repository structure

```text
addon/
  components/
    IntelligenceWorkspace.js
    EvidenceDrawer.js
    FreshnessBadge.js
    ScanCoverage.js
    ChangeProposalPanel.js
  shared/
    graph-model.js
    graph-repository.js
    graph-service.js
    snapshot-model.js
    finding-model.js
    change-model.js
    impact-service.js
    collector-registry.js
    policy-engine.js
  collectors/
    tooling-dependency-collector.js
    flow-collector.js
    apex-collector.js
    formula-collector.js
    layout-collector.js
    permission-collector.js
    audit-collector.js
  workers/
    intelligence-worker.js
    intelligence-worker-client.js
  change-intelligence.html
  change-intelligence.js
  change-intelligence.css
tests/
  unit/
    graph-service.test.mjs
    impact-service.test.mjs
    collector-registry.test.mjs
    policy-engine.test.mjs
  e2e/
    metadata-graph.spec.js
    change-intelligence.spec.js
  performance/
    graph-large-org.test.mjs
```

Existing feature services should migrate incrementally to the graph. Do not rewrite all working pages at once.

## 11. Definition of production-ready

A new intelligence feature is production-ready only when:

1. Salesforce APIs and required permissions are documented.
2. Capability-unavailable and partial-success behavior is tested.
3. Every conclusion has evidence, freshness, confidence, and limitations.
4. Cache data is bounded, org-scoped, versioned, and clearable.
5. Loading is progressive, cancellable, and usable in a large-org fixture.
6. Keyboard and screen-reader flows work.
7. Raw Salesforce errors remain available without exposing secrets.
8. Unit, browser, regression, and performance tests pass.
9. Real-org acceptance covers admin and restricted-user sessions.
10. Security review covers injection, imports/exports, credentials, cross-org cache isolation, and write confirmation.
11. Documentation explains how to use the feature and what it cannot prove.
12. No existing Inspector authentication or Salesforce client was duplicated.

## 12. Recommended order and immediate next project

Do not begin with the backend agent.

The immediate next project should be:

> **Unified Metadata Graph 2.0 + Change Impact Simulator MVP**

MVP scope:

- reuse Flow Intelligence, Dependencies Explorer, Permission Analysis, Likely Unused, and Metadata 360 evidence;
- add the graph repository and worker;
- support CustomObject, CustomField, Flow, ApexClass, ApexTrigger, ValidationRule, Layout, FlexiPage, PermissionSet, and Profile;
- show Used By, Depends On, path evidence, freshness, and unknowns;
- simulate deactivate/delete/field-change proposals without mutation;
- generate an impact report, test checklist, and package candidate;
- exclude AI from acceptance criteria.

This creates the trusted context that later documentation, troubleshooting, deployment, governance, and AI agents all require.

## 13. Success measures

Measure product value without collecting customer org metadata remotely:

- time from opening the extension to identifying a component's direct consumers;
- percentage of displayed relationships with viewable evidence;
- percentage of scans that complete partially rather than fail entirely;
- cached search and graph interaction latency;
- number of potentially missing package dependencies found before validation;
- number of permission results with complete source traces;
- false-certainty defects (`unused`, `safe`, or `denied` without sufficient evidence) - target zero;
- user-triggered exports and repeat usage, using privacy-preserving local counters unless telemetry is explicitly introduced and consented to;
- agent unsupported-claim and unapproved-write rates - target zero for both before release.

## 14. Sources and platform constraints

- [Sweep - agentic metadata layer, dependency mapping, impact analysis, governance, and documentation](https://www.sweep.io/)
- [Sweep Salesforce metadata analysis overview](https://e.sweep.io/salesforce)
- [Salesforce REST API resource reference](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-list.html)
- [Salesforce profiles and permissions data model](https://developer.salesforce.com/docs/platform/data-models/guide/profiles-and-permissions-management.html)
- [Salesforce Tooling API reference](https://resources.docs.salesforce.com/latest/latest/en-us/sfdc/pdf/api_tooling.pdf)
- [Salesforce Metadata API deployment lifecycle](https://developer.salesforce.com/blogs/2025/09/take-a-deep-dive-into-metadata-api-deployments)
- [Salesforce validate-only deployment command and semantics](https://developer.salesforce.com/docs/platform/salesforce-cli-reference/guide/cli_reference_project_deploy_validate.html)
- [Salesforce Metadata API limits](https://developer.salesforce.com/docs/platform/salesforce-app-limits-cheatsheet/guide/salesforce-app-limits-platform-metadata.html)
- [Salesforce source tracking and SourceMember](https://developer.salesforce.com/blogs/2020/04/a-deep-dive-into-source-tracked-projects)
- [Salesforce Setup Audit Trail](https://help.salesforce.com/s/articleView?id=admin_monitorsetup.htm&language=en_US&type=5)
- [Salesforce GraphQL object metadata](https://developer.salesforce.com/docs/platform/graphql/guide/query-objectinfo.html)
