# Feature Dependency Map

How the four Developer Intelligence Workbench features reuse, extend, and add to the existing
extension. **Rule: reuse before creating; extend before replacing; never duplicate Salesforce API logic.**

## Shared foundation (Phase 1) — consumed by every feature

```
components/relationship/evidence models
        ▲            ▲            ▲
        │            │            │
Flow Intelligence  Permission  Likely Unused   Contextual AI
(Phase 2)          Analysis    (Phase 4)       Explain (Phase 5)
        │            │            │            │
        └────────────┴─────┬──────┴────────────┘
                     ┌─────┴─────┐
                     │Request    │   cache checking, batching, concurrency,
                     │Planner    │   dedupe, incremental fetch, retry/backoff,
                     └─────┬─────┘   API-limit awareness
                     ┌─────┴─────┐
                     │Salesforce │   REST / Tooling / Metadata / GraphQL /
                     │Capability │   Streaming / session / error normalization
                     │Layer      │
                     └─────┬─────┘
                     ┌─────┴─────┐
                     │  sfConn   │   EXISTING connector (never duplicated)
                     └───────────┘
```

## 1. Flow Intelligence (Phase 2)

| Concern | Reuse | Extend | New |
|---|---|---|---|
| Flow retrieval | Existing `sfConn` Tooling transport and repository-proven `Flow` queries | Paginate lightweight version rows, group active/latest definitions, then retrieve only the selected `Flow.Metadata` body | — |
| Flow parsing | `lib/flow-scanner-core.js` `Flow` class (`NODE_TAGS`, `RESOURCE_TAGS`, `VARIABLE_TAGS`, connector maps) | Map core nodes/resources/variables into **canonical components** with timestamps | — |
| Reference extraction | — | — | New deterministic extractor for record-create/update/delete `object` + fields, `apex` actions, `subflows`, formulas in assignments/decisions, referenced metadata |
| Relationship building | `dependencies-explorer` `MetadataComponentDependency` (native deps, cross-check) | Classify relationships (`native dependency`, `static reference`, `containment`, `usage`, `runtime evidence`) | — |
| Deterministic findings | Existing scan rules (severity accordion) | Add derived risks: multiple DML, complex branching, high element count, inactive referenced dependency, risky constructs | — |
| Evidence | — | Attach evidence objects to every finding (source, sourceType, timestamp, confidence, component, limitations) | — |
| UI | Existing `PageHeader` and SLDS styles | Searchable selector plus **Overview / Logic / Dependencies / Risks / Source** tabs; raw structured metadata stays in Source | Evidence-backed risk panels |
| AI | — | — | Not part of Flow Intelligence Phase 2 |

## 2. Permission Analysis (Phase 3)

| Concern | Reuse | Extend | New |
|---|---|---|---|
| User search/detail | `popup.js` Users tab (field-access-aware SOQL, `WITH USER_MODE`) | — | dedicated Permissions entry point from a User |
| Profile/PermissionSet list | `field-creator.js` `SELECT Id,Name,Profile.Name FROM PermissionSet` | Distinguish Profile vs PermissionSet sources | — |
| Assignments | — | — | `PermissionSetAssignment` queries (per-user assignments, users per permission set) |
| Object/field perms | — | — | `ObjectPermissions`, `FieldPermissions` reads via query planner (composite, batched) |
| Effective permission | — | — | Deterministic effective-access computation **traceable to source**; never fabricate; missing == *no evidence of access*, not explicit denial |
| Inverted views | — | — | User-centric / permission-centric / object-centric / field-centric views |
| Privileged-risk findings | — | — | Deterministic rules: Modify All Data, View All Data, Manage Users, Customize Application, API Enabled (from actual system permission bits) |
| Storage | — | — | In-memory only by default; never persist sensitive assignments silently |

## 3. Likely Unused (Phase 4)

| Evidence source | Reuse | New |
|---|---|---|
| Native dependencies | `dependencies-explorer` (MetadataComponentDependency) | pipe into evidence collector |
| Static references | Flow XML (Phase 2 extractor), ValidationRule/Layout metadata locally parsed | combined reference index |
| Usage evidence | `inspect.js` field-usage COUNT pattern (per-object, batched) | generalization for candidate objects |
| Local history snapshots | Storage pattern of `DataCache` | IndexedDB snapshot store (bounded, versioned) |
| Classification | — | States: `Referenced`, `Likely Used`, `Possibly Unused`, `Insufficient Evidence` with confidence + limitations |
| UI | — | View Evidence → Analyze Impact → Explicit Confirmation → Action (no direct Delete next to findings) |

## 4. Contextual AI Explain (Phase 5)

| Concern | Reuse | New |
|---|---|---|
| Provider abstraction | `PromptTemplate` (Einstein example implementation) | Provider interface: Salesforce-native / local / user-configured external; **no embedded secrets, no backend proxy** |
| Context extraction | Canonical component model + evidence model | Minimal evidence package per component type |
| Contextual triggers | `AgentforceModal` placements (flow-scanner, inspect, debug-log) | Explain entry points on Flow / Field / Apex / Permission / Impact / Log |
| Guard rails | — | Refuse unsupported claims; treat Salesforce content as untrusted; graceful provider failure; evidence surfaced with every AI answer |
| Determinism split | All deterministic analysis (Phases 2–4) must run first | AI is explain/summarize only |

## 5. Cross-cutting reuse matrix

| Shared asset | Used by | Notes |
|---|---|---|
| `sfConn` | everything | sole transport |
| `apiStatistics` | all network paths | debug observability |
| `DataCache` | metadata/schema caching phases 1/2/4 | localStorage small + storage.local large |
| `StorageHistory` | recent-items & history surfaces (Phase 6) | |
| `initScrollTable` | large result sets (permissions, likely unused) | virtualization |
| `PageHeader`, `Toast`, `ConfirmModal`, `Spinner`, `Tooltip` | all new pages | consistent UX |
| `getSobjectsList` (batched EntityDefinition) | object-centric views (Phase 3 Object-centric, Phase 4 scan scope) | API-aware batching |
| Playwright mock harness | all new E2E | `test-mock.js` pattern |

## 6. Explicit non-reuse / non-goals

- Do **not** create a second Flow engine beside `flow-scanner-core.js`.
- Do **not** create a second connector or auth path beside `sfConn` / `background.js`.
- Do **not** add a generic top-level "AI" page; AI stays contextual.
- Do **not** add destructive actions to "Likely Unused" without explicit approval + confirmation flow.
