# Flow Intelligence

Flow Intelligence is a dedicated client-side extension page. It reuses the
existing `sfConn` session/transport through the Phase 1 capability layer and
does not create a second Salesforce client or authentication path.

## Retrieval model

The picker uses the normal REST Query API's `FlowDefinitionView` as its
authoritative inventory. This is the same standard-object path already proven
by Flow Scanner and is the API representation closest to Setup's **All Flows**
view. It includes lightweight API name, label, package state, namespace,
template flag, process/trigger type, and active/latest version identity fields,
including Setup-visible installed definitions that Tooling `FlowDefinition` and
Metadata `listMetadata(Flow)` can omit.

The query follows every Salesforce `nextRecordsUrl`, rejects repeated
continuation URLs, and contains no status, package, template, or process-type
filter. It does not retrieve Flow metadata bodies. Records are deduplicated by
durable definition identity, with an API-name fallback only when Salesforce
does not expose that ID.

If `FlowDefinitionView` is unavailable in an older or restricted org, the
existing paginated Tooling `FlowDefinition` + `Flow` inventory and Metadata API
comparison remain as compatibility fallbacks. They no longer replace a
successful Setup-equivalent inventory merely because they return a different
count.

### REST Explorer request-path comparison

REST Explorer and Flow Intelligence share the same authenticated transport:
`sfConn.rest`, a relative `/services/data/v{version}/query/?q=...` endpoint,
normal API mode, and an HTTP GET. REST Explorer requests the raw XHR with an
empty response type because it is a generic response/header viewer; it shows
one HTTP response and does not automatically aggregate query continuations.
Flow Intelligence requests parsed JSON because the capability layer validates
and aggregates the response. It follows every `nextRecordsUrl` until
`done=true` and preserves every preceding page.

Initial discovery supplies no `LIMIT`, `OFFSET`, status filter, process-type
filter, or managed-package filter. An optional definition limit exists only in
the reusable capability contract and is `null` for the Flow Intelligence page;
when explicitly supplied elsewhere it is applied after all Flow version pages
have been collected and definitions have been normalized.

The visible pagination trace records, for each safe response page, the received
record count, Salesforce `totalSize`, `done`, continuation presence, HTTP
status, and duration. Comparing the accumulated raw count to Salesforce's
reported total distinguishes an API-visible population of one from a lost or
prematurely stopped continuation page without exposing Flow bodies or session
credentials.

### Metadata API discovery comparison

When `FlowDefinitionView` cannot supply an inventory, discovery reuses Download
Metadata's existing Metadata SOAP path to call `listMetadata` with
`{queries: {type: "Flow"}}` and compares it with the existing Tooling fallback.
This returns only lightweight FileProperties identities; discovery never
retrieves Flow XML. The larger compatibility inventory is retained and matching
Tooling rows enrich Metadata identities with known labels, definition IDs,
versions, status, and process type.

Metadata namespace prefixes are retained and counted, so managed components
are not silently removed. The cache records the selected discovery source and
both source counts. A failed Metadata refresh cannot replace a larger,
previously successful Metadata-backed cache with a smaller Tooling fallback.

For a Metadata-only identity, selecting the Flow calls `readMetadata` for that
single Flow through the same shared capability layer and existing `sfConn`
SOAP connection. Tooling-discovered selections keep their existing Tooling
version/detail path. Thus the complete list remains lightweight regardless of
which source wins the comparison.

Optional `FlowDefinitionView` and Tooling fields are requested through bounded
schema profiles: when Salesforce reports a field-compatibility error, the
capability layer advances to a smaller field set and marks missing facts
unavailable. Authentication, authorization, network, and other failures are
surfaced rather than treated as field fallbacks. Active and latest versions are
never inferred to be the same; when either cannot be verified, the UI displays
it as unavailable.

Only after the user selects a version does the service retrieve that version's
structured `Flow.Metadata`. All Salesforce requests follow this path:

```text
Flow Intelligence page
  -> Flow Intelligence service
  -> shared Salesforce capability layer
  -> existing sfConn
  -> Salesforce normal Query API (FlowDefinitionView inventory)
  -> Salesforce Tooling or Metadata API (selected Flow detail / fallback)
```

Changing tabs does not refetch Salesforce data. The normalized lightweight
list and selected analysis use the Phase 1 cache with explicit freshness.
`Refresh Flows` bypasses the list cache and repeats complete discovery, while
the selected Flow's `Refresh` action bypasses its analysis cache.

The expandable **Flow discovery diagnostics** panel is visible during loading,
success, empty, and error states. It reports the endpoint, objects, selected
compatibility-profile SOQL, HTTP status, error category, request/discovery
duration, refresh timestamp, raw record/page counts, normalized count, cached
count, and searchable count. It also shows a bounded normalized-identifier
sample and dynamic label/API match counts for the current search.

Live discovery responses retain lightweight raw identifiers only in page
memory, allowing the panel to prove whether the current query existed before
normalization. Those raw identifiers are deliberately removed before writing
the Phase 1 list cache. A cache hit says that raw evidence requires a manual
Refresh. Adding `debug=1` remains an optional console mirror; the visible panel
does not depend on it. Session credentials and Flow bodies are never logged.

## Local analysis

The page reuses the existing bundled Flow Scanner core as an available Flow
tooling dependency and leaves the Flow Scanner page/rules unchanged. Its local
service normalizes Salesforce's structured `Flow.Metadata` result into a small
developer-facing model, extracts static references, and produces typed Phase 1
relationships/evidence. It does not upload Flow metadata or call an AI service.

Supported metadata is shown as verified facts. Unsupported elements and runtime
usage are explicitly unavailable; no absence is reported as zero usage.

The Overview, Diagram, Tree, Dependencies, Impact, Risks, and Report views are derived locally from the
selected version. Findings are deterministic and retain their evidence links;
runtime-use findings remain unknown when no runtime evidence was retrieved. Raw
metadata is an advanced Source view, rendered as text and never injected as
HTML.

The final page separates the selected analysis into Overview, Diagram, Tree,
Dependencies, Impact, Risks, Report, and Source views. The renderer-neutral
graph contains only parsed nodes and explicit connector targets. Diagram branch
labels come from connector metadata, node selection displays the original
parsed node payload, and unresolved targets are labeled `Unsupported / Unknown`
instead of disappearing. Diagram and Tree rendering are capped at 400 nodes for
browser responsiveness; the complete parsed metrics, report, and source remain
available.

Measured structure reports element, decision, loop, assignment, query, DML,
Apex-action, subflow, and unsupported-element counts. It assigns no synthetic
complexity score. Unsupported element-shaped metadata produces an explicit
unknown-severity deterministic finding with evidence limitations.

Finding severity is rule-based: an Apex action, multiple record writes (at
least two), any delete, multiple deletes (at least two), multiple decisions (at
least two), or more than 50 parsed elements is `medium`; a subflow is `low`;
unsupported constructs and unavailable runtime-frequency evidence are
`unknown`. These are structural maintainability signals, not runtime frequency
or business-impact scores.

For a selected Salesforce Flow, the service queries
`MetadataComponentDependency` through the shared capability layer for both the
validated Flow version and definition IDs when Salesforce exposes them:
`MetadataComponentId = <ID>` for native forward dependencies and
`RefMetadataComponentId = <ID>` for native reverse dependencies.
These are marked `NATIVE`; locally parsed object, field, Apex, subflow, and other
references remain `PARSED/STATIC`. A zero native response is presented as
incomplete evidence, never as proof of zero impact.

The Report view is generated entirely in the browser from the normalized model,
metrics, relationships, evidence, findings, retrieval time, and limitations. It
can be copied or downloaded as text. The `Explain` action is deliberately
disabled as `AI not configured`; no Flow content is sent outside Salesforce.

The catalogue provides separate Flows and Templates filters using only the
live `IsTemplate` fact. An empty Templates filter states that Salesforce exposed
no templates. `Create Flow in Salesforce` navigates to Salesforce Setup and the
extension does not implement an authoring surface.

## UI states and limitations

The page distinguishes list loading, zero Salesforce results, local search with
zero matches, API failure, selected-Flow loading, and success. Errors include a
concise message, retry action, and expandable Salesforce technical details.
Search is local, Unicode-normalized, case-insensitive, and whitespace-normalized
across labels and API names. Missing optional label, package state, process
type, or trigger information is presented as `Unavailable`; the page does not
derive or fabricate those values from an API name.

The lightweight picker does not prove runtime usage, resolve dynamic metadata
references, or guarantee that optional fields exist in every org/API version.
Those limitations remain visible in the normalized model and findings.

An installed managed or Salesforce-provided template can be visible in Setup
and `FlowDefinitionView` while its implementation body remains protected by
package intellectual-property controls. Such a definition remains searchable
and identifiable in the picker. Flow Intelligence analyzes it only when the
authenticated session can retrieve the selected version through Tooling or
Metadata API. If both detail paths return no accessible body, the page renders
an inventory-only result from verified `FlowDefinitionView` fields (identity,
status, type, version, package state, and template state). Logic, dependencies,
findings, and source are explicitly unavailable instead of being shown as
empty or fabricated. Authentication and transient Salesforce failures still
remain errors and are never hidden by this fallback.

The Salesforce navigation action deep-links only an unmanaged, non-template
definition with a validated `300` FlowDefinition ID. Installed, protected,
template, inventory-only, or invalid-ID selections open the stable Flows Setup
inventory instead, preventing the Salesforce “URL No Longer Exists” page.
