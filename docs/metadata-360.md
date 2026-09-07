# Metadata 360

Metadata 360 is the component-centered entry point for the Developer Intelligence Workbench. It answers a bounded question: **what can the authenticated Salesforce session prove about this selected metadata component?**

## How to use it

1. Open **Metadata 360** from the popup's **Intelligence** section.
2. Choose a component type. Use **All supported types** only when the type is unknown because it queries several independent Salesforce sources.
3. Enter a label, API name, or Salesforce ID and select a returned Salesforce result.
4. Read **Overview**, then inspect **Dependencies**, **Used By**, **Impact**, and **Evidence**.
5. Open **Access** or **Usage** when needed. Those sources are lazy and are not queried before their tab is opened.
6. Use **View component** to navigate between verified dependency endpoints. Use **Open in Salesforce** for Setup comparison.
7. **Explain Component** is optional. It sends only the bounded evidence visible in the drawer through the existing Salesforce-native Contextual AI provider.

## Architecture

```text
Metadata 360 UI
  -> Metadata360Service (orchestration only)
     -> PermissionAnalysisService (lazy Access)
     -> UnusedMetadataService (lazy Usage)
     -> SalesforceCapabilityLayer (scoped search/dependency reads)
        -> existing sfConn -> Salesforce
```

There is no Metadata 360 authentication flow, Salesforce client, backend, or remote database. Search and profiles use a short-lived in-memory cache. Only eight lightweight recent component identities are kept in host-scoped `localStorage`; raw metadata bodies and permission reports are not stored there.

## Supported search types

Flow, Apex Class, Apex Trigger, Custom Object, Custom Field, Validation Rule, Layout, Permission Set, Profile, User, Record Type, Lightning Web Component, Aura Component, Email Template, Custom Label, and Static Resource.

Salesforce API availability still depends on the authenticated user's permissions and org/API semantics. A failed type is reported as unavailable and is never converted into “does not exist.”

Explicitly unsupported in this page:

- Custom Metadata records: reliable search requires separate type and record discovery.
- Workflow Rules: no reliable scoped shared capability is currently available.
- Process Builder: represented through Flow when Salesforce exposes it there.
- Named Credentials and Connected Apps: visibility and safe field contracts vary by API and administrative permission.

## Evidence and claim semantics

- Dependencies and Used By come from Salesforce `MetadataComponentDependency` records.
- Impact is deterministic and based on verified incoming-reference counts. If either direction fails, impact is **Unknown**.
- At most 200 relationship details are materialized in one profile (100 per direction); Salesforce-reported direction counts remain visible.
- “No dependency detected” is not “no dependency exists.” Dynamic Apex, runtime values, packages, external systems, and unsupported dependency types may be absent from Salesforce's index.
- Usage classifications never authorize deletion. Failure is **Unknown**, not unused.
- Access shows grant evidence and never treats a failed or missing source as denial.

## Verification

```bash
node --test tests/unit/metadata-360-service.test.mjs
npx playwright test tests/e2e/metadata-360.spec.js --project=chromium --workers=1
npx playwright test tests/e2e/popup.spec.js --grep "Metadata 360"
npx eslint addon/metadata-360.js addon/shared/metadata-360-service.js tests/unit/metadata-360-service.test.mjs tests/e2e/metadata-360.spec.js
npm run chrome-release-build
npm run firefox-release-build
```

Mocked browser tests prove UI behavior and request shape. They are not real-org acceptance evidence. Real-org acceptance requires searching representative types in an authenticated browser, comparing identities and Setup links, opening both dependency directions, testing a deliberately restricted user, and recording any API-specific unavailable states.
