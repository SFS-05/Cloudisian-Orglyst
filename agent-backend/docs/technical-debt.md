# Technical debt register

Debt found while building the agent backend, recorded so it is not silently
carried. Each entry states what is wrong, the likely root cause, why it was
deferred, and what would close it.

---

## TD-1 — Extension ESLint modernization is deferred

**Status:** open · deferred out of Phase 1 · non-blocking in CI

Extension ESLint modernization is deferred. Current non-blocking lint output is
dominated by existing and vendored code plus configuration scope issues, not by
defects introduced in this work.

### Observed

A clean checkout reports **19,096 problems (19,086 errors, 10 warnings)** across
60 files from `npm run eslint`.

### Likely root causes

Two, and neither is a code-quality problem in first-party source.

**1. Flat-config ignore scoping.** In `eslint.config.mjs` the `ignores` array
sits in a config object that also defines `rules`. Under ESLint flat config an
`ignores` key alongside other keys is *scoped to that config object*, not
global — a global ignore requires `{ ignores: [...] }` as the object's only key.
The listed files are therefore still linted: `addon/react-dom.js` contributes
788 problems despite appearing in the list.

**2. Vendored third-party code is not ignored at all.** `addon/lib/**` is absent
from the ignore list entirely:

| File | Problems | What it is |
|---|---|---|
| `addon/lib/flow-scanner-core.js` | 7,480 | Minified `lightningflowscanner` bundle |
| `addon/lib/cometd/*` | ~3,800 | Vendored CometD client |
| `addon/lib/prism/prism.js` | 1,649 | Vendored Prism syntax highlighter |
| `addon/react-dom.js` | 788 | Vendored React (listed but not ignored, see 1) |

Those four account for roughly 14,000 of the total — about 73% — and none of it
is code this project authors or should lint.

### Why deferred

ESLint is `continue-on-error: true` in `.github/workflows/extension.yml`, so it
blocks nothing. A broad cleanup would touch a large number of extension files
and belongs in its own reviewable change set, not inside backend consolidation.
It must not gate Phase 2.

### Closing it

1. Move `ignores` into its own config object so it applies globally.
2. Add `addon/lib/**` and the remaining vendored bundles.
3. Re-measure; the residual first-party count is the real backlog.
4. Fix that residue, then remove `continue-on-error` so lint becomes a hard gate.

### Do not claim

Extension lint is **not** clean. Any report saying otherwise is wrong until the
steps above are done and the gate is made blocking.

> Correction of record: the Phase 0 audit stated "1 pre-existing error" for
> extension lint. That figure came from running ESLint against a single file,
> not `npm run eslint`. The real number is above.

---

## TD-2 — `manifest-firefox.json` has drifted from the Chrome manifest

**Status:** open · pre-existing · not touched by any backend phase

`addon/manifest-firefox.json` is MV2 at version `2.0.0` while
`addon/manifest.json` is MV3 at `2.1.0`. The Firefox manifest omits
`flow-intelligence.html`, `debug-log.html` and `dependencies-explorer.html` from
`web_accessible_resources`, and carries no `commands` block, so none of the 24
keyboard shortcuts exist on Firefox.

Relevant to the backend only in Phase 10: any agent UI added to the extension
needs an entry in **both** manifests or it ships broken on Firefox.

---

## TD-3 — The extension cannot yet reach the backend

**Status:** open · by design until Phase 10

`addon/manifest.json` declares only `cookies` and `storage`, and all 14
`host_permissions` entries are Salesforce domains. Calling an agent API requires
adding a host permission, which is a user-visible permission prompt and a
store-review surface. No `content_security_policy` is declared either.

This is deliberate: Phase 1 does not touch the extension. It is recorded so the
permission change is planned rather than discovered late.
