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

### User Access 360 (User mode)

The User mode is **User Access 360** (`addon/user-access-360.js`) on the shared engine
`addon/shared/user-access-service.js`, which reuses the capability layer, evidence
model, cache, planner concurrency and the five-state model
(Granted / Not Granted / Not Detected / Unknown / Unavailable).

| Concern | How |
|---|---|
| User search | Bounded, paged, debounced, cancellable SOQL over name, username, email, alias, federation ID, profile, role and license (`searchUsers`); never loads the whole User table |
| Permission sources | Profile, Permission Sets, Permission Set Groups (with components and muting sets), permission set licenses, direct groups and queues; each source keeps its kind |
| System permissions | Every `Permissions*` field in the org's `PermissionSet` describe, read in chunks of 80 fields (one GET cannot carry ~450 fields); a field the org does not return is Unknown on its own |
| Effective access | `combinePermission` keeps the source of every grant; group grants name the component permission set they come from |
| Objects / fields | Object matrix loaded after the core; field access loaded lazily for one object, with non-permissionable fields following object access |
| Flows | Explicit flow access proves the user can run a flow; Run Flows alone only once the flow's metadata shows it does not restrict access (`isAdditionalPermissionRequiredToRun`), otherwise Unknown |
| Ownership / records | `COUNT()` by `OwnerId` and `CreatedById` separately (running user's visibility); record access uses `UserRecordAccess` as Salesforce's verdict, explained by owner, share rows, groups/role and View All / Modify All, with the unobservable mechanisms stated |
| Explain / compare / reverse | `explainAccess` (why and why not), `compareUsers`, and reverse lookups for objects, fields, any system permission, flows and permission sets |
| Validation | `scripts/validate-user-access.mjs` runs the same engine against a real org through the Salesforce CLI and compares it with Salesforce's own `UserEntityAccess` / `UserFieldAccess` |

### Popup navigation: Command · Intelligence · Monitor · Agent

The popup's primary navigation (`AllDataBox` in `addon/popup.js`) is four sections. The upstream
Objects / Users / Shortcuts / Org boxes have **no tab row**: they open as *tools views* (with a back
button) from Command results ("Tools"), quick actions (Record / Object / User tools, My user tools),
Monitor (Org details) or the O / U / S / R keys, so Show all data, Login As, reset password, debug logs
and the org details stay available. Nothing is fetched until the popup is opened; the engines load
with a dynamic `import()` on first use (`addon/components/popup-services.js`), on the existing `sfConn`
(one capability layer and cache per org). The last section is kept per browser tab; otherwise the
default chosen in Options → Default Popup Tab (Command, Intelligence, Monitor or Agent; an old choice of
an upstream tab opens Command).

| Section | Component | Built from | Loads |
|---|---|---|---|
| **Command**: find anything | `CommandPanel.js`, `RecordPreview.js` | `shared/command-catalog.js` (tools, intelligence, Setup pages, question routing, quick actions: pure), `shared/command-search-service.js` (records by SOSL, users, objects, fields, flows, Apex, permissions, metadata through the capability layer's existing searches), `shared/record-preview-service.js` (compact-layout preview, one-field quick edit) | Instant local results; Salesforce groups per keystroke pause (≥ 3 characters); a preview when asked |
| **Intelligence**: understand Salesforce | `IntelligencePanel.js` | `INTELLIGENCE_FEATURES` (each opens its existing page, with the open page as subject) and `shared/risk-overview-service.js` (org risk overview) | The overview only on "Analyze org" |
| **Monitor**: what changed, what needs attention | `MonitorPanel.js` | `shared/monitor-service.js` (Setup Audit Trail, changed metadata, high-impact access and grants, flows, failed Apex jobs, limits, Health Check, LoginHistory, the last Likely Unused scan) and `shared/change-tracking.js` (snapshots in this browser, exact differences) | When opened, each source separately; Refresh reloads |
| **Agent**: ask, explain, act | `AgentPanel.js`, `shared/agent-client.js` | Deterministic routing to the features and Monitor; chat with the backend Agent in the popup after Sign in with Salesforce, or the Agent app with the question filled in | Only when Send is pressed |

**On this page** (Command home) is the page card (`ThisPagePanel.js` + `PageContextService`):

| Page | Card | Evidence |
|---|---|---|
| Record | Owner, last change, **your** Read/Edit/Delete/Transfer and why, what runs on save | `UserRecordAccess` (Salesforce's verdict) + share rows + `FlowDefinitionView` + `ApexTrigger` |
| Object / field (Object Manager) | Your CRUD / FLS, record count, automation | Object describe for the running user + `/limits/recordCount` |
| Flow (Flow Builder / Setup) | Type, trigger, run mode, whether it restricts access, top findings | Flow metadata (Tooling) + Flow Intelligence analysis + `SetupEntityAccess` |
| User | Identity, access areas, high-impact permissions | User Access 360 core, limited to the permissions the card shows |
| Permission set / profile | What it grants and how many users it affects | `permissionSetImpact` |
| Anything else ("Your access") | The running user's own access and owned records | `/services/oauth2/userinfo` + the same user core |

**Monitor never estimates.** Every item names its source; a source Salesforce does not expose, or does
not allow for this user, shows **Unavailable** with the reason. Failed flow runs are always Unavailable:
Salesforce reports them only through flow error emails or Event Monitoring. Signals use neutral labels
(High Impact, Review Recommended, Changed, Detected).

- *Security health*: Salesforce's own Health Check (`SecurityHealthCheck`, `SecurityHealthCheckRisks`,
  Tooling API) and LoginHistory (7 days, latest 2000): repeated failures (5+), and IPs or countries new
  for a user **within the window** (the window is all the evidence; a user's first login is never "new").
- *Change tracking*: a snapshot per org per day in IndexedDB `sfiai_monitor` (high-impact holders,
  permission sets and their high-impact permissions, flows and active versions, custom fields, Apex
  classes; identities and settings only, never record data; 30 kept per org). The diff against a week back
  (or any kept snapshot) lists who gained or lost access, new active flow versions, new or deleted fields
  and classes. A category one snapshot could not read is "not comparable", never "no changes".

**Writes from the popup** are explicit and confirmed: a quick edit changes one field the user can update
(describe `updateable`, a simple type), validated by type, shown old → new, sent only after "Save change",
with the same optional headers as Show all data edits. The popup's capability layer passes
`forbiddenBanner: false`, so one forbidden source does not mask the popup (the connector's default is unchanged).

**Deep links** (so every result opens an existing feature on its subject):
`permission-analysis.html?user=<Id|me>&tab=&record=`, `?find=<name>`, `?mode=object|field|permission&subject=`;
`metadata-360.html?type=<type>&q=<API name or Id>&tab=<tab>` (with a type, an exact match opens; `q` alone is only filled in);
`flow-intelligence.html?flowId=&flowDefId=`; `inspect.html?objectType=&recordId=`.

**Keyboard:** Ctrl/Cmd+K focuses Command search from anywhere; ←/→/Home/End move between sections;
↑/↓/Enter/Esc work the result list; **O / U / S / R** open the tools views; **A / F / N** run Show all
data, field API names and New for the open record. Typing in any search or Agent box never triggers a shortcut.

**The Agent** (FastAPI backend + `agent-demo`) is reached two ways. In the popup, `AgentClient` uses the
same API as the Agent app: Sign in with Salesforce (the backend's own OAuth, in its own window; the popup
polls `/session` with a one-time nonce), then `/agent/chat` with the backend session token; requests
omit cookies, so the browser's Salesforce session is never sent. The backend must allow the extension
with `AGENT_EXTENSION_ORIGINS=chrome-extension://<id>` (the popup shows the exact line when it is
missing). Proposed changes appear as a confirmation card and run only on confirm. Or the Agent app opens
with the question in `#ask=` (filled in, not sent). URLs are set in Options → Agent.

On the backend, "what changed" and "who can / who has" questions route to two deterministic workflows
(`SALESFORCE_CHANGES`, `SALESFORCE_ACCESS` in `app/agent/intent.py` / `workflows.py`): fixed read-only
queries (WHERE + LIMIT 25, or a COUNT) through the same MCP read policy, every listed line a returned row
cited to its evidence, and a limitation stated for any source the connected user cannot read.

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
- AI stays contextual inside the intelligence pages (it explains verified evidence only). The popup's
  **Agent** section is the one AI entry point: it routes answerable questions to those features and
  Monitor first, and otherwise opens the existing Agent app; it is not a second chatbot.
- Do **not** add destructive actions to "Likely Unused" without explicit approval + confirmation flow.
