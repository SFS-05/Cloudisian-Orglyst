# Storage Map

The extension persists configuration, history, and caches entirely in the browser. **No remote
storage.** This map records what exists today and where the workbench will add storage.

## Layers currently used

| Layer | Current usage | New workbench usage (Phase 1) |
|---|---|---|
| `localStorage` | preferences, histories, small caches, host-scoped tokens and org flags | only small configuration/preferences (e.g. AI provider selection, cache durations) |
| `sessionStorage` | ephemeral session facts (orgInfo, instance status, latest API version, event-monitor channel lists, cometd reload) | ephemeral state only |
| `chrome.storage.local` | `DataCache(isLarge=true)` (SObjects list cache, gzip) | none new (prefer IndexedDB for structured store) |
| `IndexedDB` | **not used today** | new: bounded, versioned intelligence store for Likely Unused snapshots + large local analysis artifacts |

## Key namespaces

### Host-scoped (prefix = `{sfHost}`)

| Key | Content |
|---|---|
| `{sfHost}_access_token` | session token (OAuth/connected app) — treated as secret |
| `{sfHost}_clientId` | connected-app client id |
| `{sfHost}_code_verifier` | PKCE verifier (temporary) |
| `{sfHost}_isSandbox`, `{sfHost}_orgInstance`, `{sfHost}_trialExpirationDate` | org environment facts (seeded by `sfConn.getSession`) |
| `{sfHost}_customFavicon` | custom favicon color |
| `{sfHost}_exportAgentForcePrompt` | Agentforce prompt template name for Data Export |
| `{sfHost}_contextualAiPrompt` | Developer name of the published Salesforce Flex Prompt Template used by Contextual AI Explain; no generated content or evidence is persisted |
| `{sfHost}_metadata360Recent` | At most eight lightweight recent component identities used for Metadata 360 navigation; no raw metadata, permission report, token, or AI output |
| `{sfHost}_userSearchExclusions` | user-search exclusions (org-specific) |
| `{sfHost}_orgInfo` (sessionStorage) | org info (Id, InstanceName, OrganizationType) |
| `{sfHost}_latestApiVersionFromOrg` (sessionStorage) | max API version |
| `{sfHost}_instanceStatus` (sessionStorage) | instance status JSON |
| `{sfHost}_{channelType}` (sessionStorage) | event-monitor platform event channel lists |
| `{sfHost}_cache_{cacheKey}` | `DataCache` small-cache entries (with `timestamp`, `durationHours`, optional `sfHost` guard) |

`sessionStorage` key `org.cometd.reload` holds CometD reload state.

### Global preferences (sample)

`apiVersion`, `defaultPopupTab`, `hideButtonsOption`, `hideExportButtonsOption`, `hideFlowScannerButtonsOption`,
`openLinksInNewTab`, `lightningNavigation`, `colorizeProdBanner`, `colorizeSandboxBanner`, `prodBannerText`,
`popupArrowOrientation`, `popupArrowPosition`, `popupHeighDynamictMode`, `overrideColorsOption`,
`numberOfQueriesInHistory`, `numberOfQueriesSaved`, `queryTemplates`, `requestTemplates`,
`insextQueryHistory`, `insextSavedQueryHistory`, `restExploreDisplayOptions`, `csvSeparator`,
`useBomForCsvExport`, `displayQueryPerformance`, `includeFormulaFieldsFromExportAutocomplete`,
`enableQueryTypoFix`, `hideObjectNameColumnsDataExport`, `preventLineWrapDataExport`,
`userDefaultSearchFieldsOptions`, `metadataShortcutSearch`, `metadataShortcutSearchOptions`,
`enablePermSetSummary`, `debugLogTimeMinutes`, `debugLogPageSize`, `debugLogFetchBodies`,
`flowScannerRules`, `flowScannerHistorySize`, `cacheDuration_sobjectsList`, `enableSobjectsListCache`,
`preloadSobjectsBeforePopup`, `enableRecentlyViewedRecords`, `enableEntityDefinitionCaching`,
`includeManagedMetadata`, `deployOptions`, `fieldCreatorIncludeManaged`, `displayInspectTableBorders`,
`latestReleaseNotesVersionViewed`, `faviconSmartMode`, `apiDebugStatisticsMode`, `apiDebugStatistics`,
`qaInternalMode`, `greyOutSkippedColumns`, `showLocalTime`, `useSObjectContextOnDataImpoltrink`, `openLinksInNewTab`.

Buttons checkboxes are stored as JSON arrays under `hide…ButtonsOption` / `overrideColorsOption` /
`metadataShortcutSearchOptions` / `restExploreDisplayOptions` keys.

## Retention & sensitivity rules for the workbench

1. **Never persist Salesforce record data in localStorage.** Keep in-memory only.
2. **Never persist permission assignments / object / field permission results** by default; if a user
   explicitly asks to export, write a file — not storage.
3. **IndexedDB** (`intelligence` DB):
   - stores: `components`, `relationships`, `evidence`, `snapshots`, and
     `analysisResults`, each with a TTL and maximum entry count.
   - `IntelligenceRepository` accepts only canonical artifacts and compact,
     evidence-linked summaries; it rejects `records` and `rawRecords` fields.
   - UI states each snapshot is a *local observation*, not org history.
4. **All localStorage caches carry `timestamp` + `durationHours`** (existing `DataCache` contract) so
   freshness semantics stay explicit and never look "current" without a refresh path.
5. Only the *user's* extension view of a cache is authoritative; every freshness-sensitive display
   exposes the retrieved timestamp and a "Refresh from Salesforce" action.
6. Metadata 360 search/profile caches are memory-only and expire after three minutes. Access and
   Usage reuse the in-memory caches and evidence semantics of their owning feature services.
