/**
 * Utilities: the general-purpose tools (data, metadata, developer, org).
 *
 * They stay fully working, in their own pages, but they are secondary to
 * Orglyst's own features: Command lists them last, folded away. One catalog
 * drives both that list and the popup's single-key shortcuts, so a shortcut
 * never depends on a link being on screen. Import-pure.
 */
export const UTILITY_GROUPS = Object.freeze({
  DATA: "Data",
  METADATA: "Metadata",
  DEVELOPER: "Developer",
  ORG: "Org"
});

/**
 * The utilities available in this popup, grouped.
 *
 * hrefs come from the popup (some carry the open page as context, e.g. a SOQL
 * query for Data Export); `show(id)` mirrors Options > "hide buttons".
 */
export function buildUtilities({hostArg = "", exportHref = null, importHref = null, limitsHref = null, eventMonitorHref = null,
  fieldCreatorHref = null, apiStatisticsHref = null, legacyDownloadMetadata = false, show = () => true, home = null,
  tokenAvailable = false, apiStatistics = false} = {}) {
  const query = hostArg ? `?${hostArg}` : "";
  const groups = [
    {id: "data",
      label: UTILITY_GROUPS.DATA,
      items: [
        {id: "data-export", label: "Data Export", detail: "Run SOQL and export records", href: exportHref || `data-export.html${query}`, shortcut: "E"},
        {id: "data-import", label: "Data Import", detail: "Insert, update, upsert or delete records", href: importHref || `data-import.html${query}`, shortcut: "I"}
      ]},
    {id: "metadata",
      label: UTILITY_GROUPS.METADATA,
      items: [
        {id: "metadata-retrieve",
          label: "Download Metadata",
          detail: "Retrieve metadata as a package",
          href: `metadata-retrieve${legacyDownloadMetadata ? "-legacy" : ""}.html${query}`,
          shortcut: "D"},
        {id: "field-creator", label: "Field Creator", detail: "Create fields in bulk", href: fieldCreatorHref || `field-creator.html${query}`, shortcut: "T"},
        {id: "dependencies-explorer",
          label: "Dependencies Explorer",
          detail: "The original dependency browser (Org Explorer 360 shows dependencies in context)",
          href: `dependencies-explorer.html${query}`,
          shortcut: "C"}
      ]},
    {id: "developer",
      label: UTILITY_GROUPS.DEVELOPER,
      items: [
        {id: "debug-log", label: "Logs Viewer", detail: "Read Apex debug logs (beta)", href: `debug-log.html${query}`, shortcut: "V"},
        show("explore-api") ? {id: "explore-api", label: "API Explorer", detail: "Browse the REST API", href: `explore-api.html${query}`, shortcut: "X"} : null,
        {id: "rest-explore", label: "REST Explorer", detail: "Send REST requests", href: `rest-explore.html${query}`, shortcut: null},
        {id: "event-monitor",
          label: "Event Monitor",
          detail: "Platform events and change data capture",
          href: eventMonitorHref || `event-monitor.html${query}`,
          shortcut: "M"},
        apiStatistics ? {id: "api-statistics",
          label: "API Debug Stats",
          detail: "Calls this extension made",
          href: apiStatisticsHref || `api-statistics.html${query}`,
          shortcut: "B"} : null
      ]},
    {id: "org",
      label: UTILITY_GROUPS.ORG,
      items: [
        show("org-limits") ? {id: "limits", label: "Org Limits", detail: "API, storage and platform limits", href: limitsHref || `limits.html${query}`, shortcut: "L"}
        : null,
        home ? {id: "home", label: home.label, detail: home.detail, href: home.href, shortcut: "H", external: true} : null,
        show("generate-token") && tokenAvailable ? {id: "generate-token",
          label: "Generate Access Token",
          detail: "For the REST and data tools",
          href: "#",
          action: "generate-token",
          shortcut: null} : null,
        show("options") ? {id: "options", label: "Options", detail: "Extension settings", href: `options.html${query}`, shortcut: "P"} : null
      ]}
  ];
  return Object.freeze(groups.map(group => Object.freeze({...group, items: Object.freeze(group.items.filter(Boolean).map(Object.freeze))}))
    .filter(group => group.items.length));
}

/** The utility a single-key shortcut opens (E for Data Export...), or null. */
export function utilityForShortcut(groups, key) {
  const wanted = String(key || "").toUpperCase();
  if (wanted.length !== 1) return null;
  for (const group of groups || []) {
    const item = group.items.find(entry => entry.shortcut === wanted);
    if (item) return item;
  }
  return null;
}

/** Every utility, flat (for search and counts). */
export function allUtilities(groups) {
  return (groups || []).flatMap(group => group.items.map(item => ({...item, group: group.label})));
}
