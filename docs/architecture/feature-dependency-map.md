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
| **Command**: find it, navigate, start | `CommandPanel.js`, `RecordPreview.js`, `OrgExplorer.js`, `InvestigationCenter.js` | `shared/command-catalog.js` (quick-action tiles, question routing, workspaces, recent: pure), `shared/command-search-service.js` (records by SOSL, users, objects, fields, flows, Apex, permissions, metadata through the capability layer's existing searches), `shared/record-preview-service.js`, `shared/org-explorer-service.js`, `shared/investigation-service.js`, `shared/utility-catalog.js` | Instant local results; Salesforce groups per keystroke pause (≥ 3 characters); everything else only when opened |
| **Intelligence**: understand Salesforce | `IntelligencePanel.js` | `INTELLIGENCE_FEATURES` (each opens its existing page, with the open page as subject) and `shared/risk-overview-service.js` (org risk overview) | The overview only on "Analyze org" |
| **Monitor**: what changed, what needs attention | `MonitorPanel.js` | `shared/monitor-service.js` (Setup Audit Trail, changed metadata, high-impact access and grants, flows, failed Apex jobs, limits, Health Check, LoginHistory, the last Likely Unused scan) and `shared/change-tracking.js` (snapshots in this browser, exact differences) | When opened, each source separately; Refresh reloads |
| **Agent**: ask, explain, act | `AgentPanel.js`, `shared/agent-client.js` | Deterministic routing to the features and Monitor; chat with the backend Agent in the popup (extension mode: its Salesforce requests run in the popup; or after Sign in with Salesforce), or the Agent app with the question filled in | Only when Send is pressed |

#### Command: Search · Quick actions · Explore · Recent · Utilities

Command is for *finding and starting*; analysis stays in Intelligence, watching in Monitor, asking in the
Agent. Its home is, in this order:

1. **Search Salesforce...**: records, users, objects, fields, flows, Apex, permissions, metadata,
   intelligence, recent items and questions. Every component result also has **Explore** (Org Explorer 360);
   a question also offers **Investigate** (Investigation Center). On a record, "fields" and "flows" put that
   object's fields or automation first; "permissions" opens this page's access.
2. **Quick actions**: the same eight tiles everywhere (Inspect record, Analyze object, Check access, Find
   dependencies, Analyze impact, Explain with AI, Metadata 360, Ask Agent), aimed at the open page when
   there is one, otherwise opening the place to choose a subject (`commandTiles`). The page's own extras
   (Record tools, Quick edit, User tools...) follow in a smaller row.
3. **Explore**: Org Explorer 360 and the Investigation Center (below).
4. **On this page**: the page card (open on a Salesforce page, closed on Home; the choice is remembered).
5. **Recent**: Viewed (opened from Command), Analyzed (components explored, questions investigated),
   Changed (Monitor's own `metadata` and `security` loads, only when the tab is opened and cached for
   Monitor: a high-impact grant opens User Access 360, a changed component opens Org Explorer's Changes),
   Pinned.
6. **Utilities**, folded away: the general-purpose tools that came with the original extension.

**Utilities** (`shared/utility-catalog.js`) are navigation only; each tool is still its own page with its
own logic: Data (Data Export, Data Import), Metadata (Download Metadata, Field Creator, Dependencies
Explorer), Developer (Logs Viewer, API Explorer, REST Explorer, Event Monitor, API Debug Stats), Org (Org
Limits, Setup Home, Generate Access Token, Options). Options → "hide buttons" still applies. The same
catalog drives the single-key shortcuts (E, I, D, T, C, V, X, M, B, L, H, P), so they work from every
section, not only when a link is on screen. The upstream "Data & Metadata", "Platform Tools", "Management"
and duplicate "Intelligence" blocks that sat under every section are gone.

**Org Explorer 360** (`OrgExplorer.js` + `OrgExplorerService`) owns no analysis: search and the
dependency profile are Metadata 360's (`Metadata360Service.search` / `loadProfile`), access is User Access
360's reverse lookups (`findUsersWithObjectAccess` / `FieldAccess` / `FlowAccess`, `permissionSetImpact`;
its Permission Analysis instance is shared, so one cache), automation is `PageContextService.automation`,
flow findings are Flow Intelligence's `analyzeFlow`, usage is Likely Unused, changes are Monitor's. Tabs:
Overview, Fields, Used By, Dependencies, Access, Automation, Impact, Changes (per type; each loads when
opened). Every number names its source in its tooltip, or shows "—" with the reason: a standard object or
field is not in Salesforce's dependency index, so its Used By is Unavailable, never 0. Components open
from one another (Back walks back), and "Open in" links go to Metadata 360, Permission Analysis, Flow
Intelligence, User Access 360 or the Dependencies Explorer on the same component. "Explain with AI" sends
the Agent the component and only the evidence already shown.

**Investigation Center** (`InvestigationCenter.js` + `InvestigationService`): Question → Evidence →
Analysis → Result → Related components, live. `classifyInvestigation` (pure) routes "why can't X edit Y"
to User Access 360 (`loadCore`, `loadObjectAccess` / `loadFieldAccess`, `explainAccess`), "who can" to its
reverse lookups, "where is X used" / "what depends on X" / "what does X depend on" to the dependency
profile, "is X unused" to Likely Unused, "why is this flow failing" to Flow Intelligence (failed runs
themselves are not readable through the API, and the result says so); anything else is handed to the
Agent. A name matching several users or components is reported, not guessed between. Investigations are
kept per org in this browser (10 recent, 30 saved): question, component identity, result and evidence
source names only; no record data, no user lists.

Shared fixes these rely on: a custom field's FieldDefinition `DurableId` holds its Id (`Account.00N...`),
so Metadata 360 now names it `Account.Region__c` with the `00N` Id for the dependency index, searches
`Object.Field` by the object's field names, and matches dependency rows on 15- or 18-character Ids.

**On this page** is the page card (`ThisPagePanel.js` + `PageContextService`):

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
data, field API names and New for the open record; the Utilities keep their letters (E, I, D, T, C, V, X, M,
B, L, H, P). Typing in any search, Explorer, Investigation or Agent box never triggers a shortcut.

**The Agent** (FastAPI backend + `agent-demo`) is reached two ways. In the popup, `AgentClient` uses the
same API as the Agent app: Sign in with Salesforce (the backend's own OAuth; the popup polls `/session`
with a one-time nonce), then `/agent/chat` with the backend session token; requests omit cookies, so the
browser's Salesforce session is never sent. The backend must allow the extension with
`AGENT_EXTENSION_ORIGINS=chrome-extension://<id>` (the popup shows the exact line when it is missing).
Proposed changes appear as a confirmation card and run only on confirm. Or the Agent app opens with the
question in `#ask=` (filled in, not sent). URLs are set in Options → AI & Agent.

*Sign-in is automatic.* When the Agent tab is opened (or a question is sent), the popup starts the sign-in
with the org's My Domain as `login_host`; the backend uses it only when it is a Salesforce My Domain and the
login app is configured with the shared login host, so the authorize page opens where the browser is
already logged in. The background page opens it in a minimized window (`agentSignIn`: Salesforce OAuth
authorize URLs only) and closes it once signed in; after 6 seconds it is shown, because Salesforce needs
the user (a first "Allow", or a login). With the External Client App set to "Admin approved users are
pre-authorized", there is nothing to click. Signing out turns automatic sign-in off for that tab until the
next question.

*How the backend reaches Salesforce.* `AGENT_SALESFORCE_PROVIDER=direct` (default): the Agent's reviewed
record tools (`sf_query`, `sf_schema`, `sf_search`, `sf_relationships`, `sf_recent`, `sf_user_info`, and
confirmed `sf_create` / `sf_update` / `sf_delete`) run as fixed Salesforce REST API calls on the
connection's My Domain (`app/salesforce/direct_client.py` over `SalesforceTransport`: pinned host, token
refresh once on an early 401, no retry for creates, bounded responses), with the user's OAuth token
(scopes `api refresh_token`). Same catalog review, permission policy and confirmations as before; no MCP
server is contacted. Hosted MCP stays available as an opt-in provider (`mcp`).

*Extension mode* (`AGENT_AUTH_MODE=extension` + `AGENT_SALESFORCE_PROVIDER=browser`): no sign-in, no
External Client App, no client credentials. The popup opens a backend session for the org its tab is
logged in to (`/auth/extension/session` with org Id, user Id, username and My Domain from
`/services/oauth2/userinfo`). The same tools build the same REST requests, but
`app/salesforce/browser_relay.py` returns them to the popup (`status: "salesforce_calls"`); the popup
checks each against `shared/browser-relay.js` (the tools' endpoints only, plain names and Ids, this org
only), makes it with `sfConn` like any other feature, and posts Salesforce's answers to
`/agent/runs/{id}/results` until the answer arrives. The backend holds no Salesforce credential; the
browser's session goes only to Salesforce. Changes are marked and run only in a run started by Confirm
(or a typed "yes" to the change on screen). Local backends only; the Agent app shows that it is not
used in this mode, and the popup hides its link.

#### Settings (`options.html`)

A sidebar with **Search settings** (matches titles, choices, tooltips and keywords across every section,
editable in place) and three groups:

- **Orglyst**: General (open the popup on, popup button, height, header, links), Command (the "On this
  page" card, popup buttons, user search, Shortcuts), Org safety (favicon, sandbox / production banners),
  AI & Agent (backend and app URLs, a **Test connection** that names the exact `AGENT_EXTENSION_ORIGINS`
  line when the backend does not answer, and every Prompt Template name in one place), Data in this
  browser (`shared/browser-data.js`: this org's Command lists, investigations, Metadata 360 recents and
  change-tracking snapshots, each with Clear; clearing everything asks for confirmation).
- **Utilities**: one section per tool (Data Export, Data Import, Field Creator, Download Metadata, Flow
  Scanner, Debug Logs, REST Explorer, Inspect, Custom Shortcuts).
- **Advanced**: API, Cache, Backup.

Section ids are stable deep links (`?selectedTab=`); older ids are aliases (`contextual-ai` → AI & Agent,
`enable-logs` → Debug Logs). Only the open section is mounted. The settings file never contains or accepts
credentials (`*_access_token`, `*_code_verifier`). Removed: the original project's internal "QA Internal"
switch. Fixed: "Start from the open object" (Data Export) was saved under a misspelled key and never applied.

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
