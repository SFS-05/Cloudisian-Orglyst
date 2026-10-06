# UI Integration Map

How the extension surfaces itself to users today, and the integration points for the workbench.

## Entry points

1. **Popup iframe** (`popup.html` + `popup.js`): a content script (`button.js`) injects a floating
   `#insext` button into every Salesforce page; clicking opens an `<iframe class="insext-popup">`.
   Locked-down surface by design:
   - `button.js` ↔ `popup.js` communicate by `parent.postMessage` (`insextInitRequest`,
     `insextInitResponse`, `insextOpenPopup`, `insextClosePopup`, `insextShowApiName`,
     `updateLocalStorage`, `command`).
   - popup passes only a filtered localStorage slice to the parent (never access tokens).
   - `background.js` forwards keyboard shortcuts to the popup via `chrome.runtime.sendMessage`.
2. **Extension pages**: every feature is a full web-accessible page (`chrome-extension://…/page.html?host=…`)
   opened in a new tab/window. MV3 `web_accessible_resources` lists 18 pages plus `inject.js`.
3. **Keyboard shortcuts** (`manifest.json` `commands`): open-popup, data-export, data-import,
   dependencies-explorer, options, metadata-retrieve, limits, field-creator, explore-api,
   rest-explore, event-monitor, flow-scanner, debug-log, api-statistics, setup/home/dev links.
4. **Contextual buttons**: `inspect-inline.js` injects an inline record inspection banner on record
   detail pages; page-level buttons are placed by page-specific logic (e.g., Flow Scanner button
   on Flow Builder).

## Common page anatomy

```
<html>
  <head> slds css, inspect-inline css, <script src=react.js>, <script src=react-dom.js>
        (<script src=lib/flow-scanner-core.js> only where needed), <script src=button.js> </head>
  <body>
    <div id=mainTabs>
    <div id=root>   ← React mounts here
    <script type=module src=<feature>.js>
  </body>
```

Every feature page follows the same model:
- `const h = React.createElement;`
- `class Model { constructor(sfHost, args){ ...; this.spinFor = createSpinForMethod(this); this.userInfoModel = new UserInfoModel(...); } didUpdate(cb){...} }`
- `initButton(sfHost, true); sfConn.getSession(sfHost).then(() => ReactDOM.render(h(App,...), document.getElementById("root")));`
- `PageHeader` (pageTitle, orgName, sfLink, sfHost, spinnerCount, user props, nav and utility items). It is the Orglyst brand bar: Cloudisian logo and wordmark, an org chip with the environment from `shared/org-environment.js` (Production / Sandbox / Developer / Trial / Scratch, shown only when the cached Organization record or the My Domain name says so), then the page title with the optional subtitle on a second line. Pages with header tabs (`navItems`, e.g. Inspect) get the `sfir-header_crowded` variant: the brand and the environment label give way first on narrower windows so the page controls keep their size. The bottom rail shows loading, production (rose) or the org's own header colour.
- Feature components + shared `Toast`/`ConfirmModal`/`Spinner`/`Tooltip`/`ColorPicker`/`AgentforceModal`.

## Popup structure (main navigation)

`popup.js` (React, class `App`): tab selector with tabs **Search** (aspects: sobjects, users,
shortcuts), **Objects**, **Users**, **Org**, plus record-count-limiting render (~100 recent items).
SObject list backed by `getSobjectsList(sfHost)` cache; user search is field-access-aware SOQL.

## Current navigation problems (motivating Phase 6)

- The **popup is a vertical list/tabs kitchen-sink**, not a command palette; recent items are capped.
- Features are **top-level buttons**; there is **no component-centered view** (a Flow is not a first-class
  navigable entity with Overview/Dependencies/Risks).
- No global metadata search across flows/classes/fields/validation rules/layouts (only SObjects/Users/shortcuts).

## Workbench UI integration plan (Phase 6)

1. **Component detail page** — generic `component-detail.html?id=…&type=…`:
   Flow → Overview / Logic / Dependencies / Usage / Risks / Explain.
   Field → Overview / References / Impact / Usage / Permissions / Likely Unused / Explain.
   User → Overview / Permissions / Activity Evidence / Logs / Explain.
2. **Search-first popup**: global search + command palette + common workflows + recent items +
   contextual actions; deep tools moved behind drills.
3. **Conceptual areas**: Search, Data, Metadata, Impact, Debug, Org Health, Developer Tools —
   implemented as navigation categories over the *same* page set (no new isolated mini-app layout).
4. New pages reuse `PageHeader`, `Toast`, `ConfirmModal`; new list-heavy screens use `initScrollTable`.

## Do not duplicate

- Do not create a second "options" system; extend `options.js` tabs.
- Do not create a second search; reuse popup search + `getSobjectsList` where possible.
- Do not fork `AgentforceModal`; extend it or create a sub-copy only if needed with explicit justification.