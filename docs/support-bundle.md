# Support Bundle

The Monitor tab's **Support Bundle** creates a local preview of the current Salesforce page, org, user, browser environment, and reproduction notes. The Page section appears only when the current URL is a Salesforce page; extension URLs are omitted. Use **Open notepad** to enter reproduction steps, expected results, and actual results in the larger text editor. Review each section and its include toggle, then copy the report as Markdown or download JSON. The extension does not upload the bundle.

## Privacy

- Redaction is on by default. Record IDs, org ID, and username are masked by default; each has a separate control. Email addresses, phone numbers, and strings that resemble secrets are masked in the final output even if the redaction switch is off.
- The bundle does not collect record field values, session IDs, access tokens, cookies, or authorization headers. Query and fragment values are stripped from the page URL. Record access is summarized as read/edit booleans.
- Reproduction notes are user-written. The final safety scan masks email and secret-like patterns in those notes.
- All processing and export happen in the browser. The user chooses whether to copy or download the result.

## Optional recent activity

The activity trail is off by default. When enabled, it stores at most 20 Salesforce page-navigation events in extension session storage, which is cleared when the browser session ends. It records Salesforce page type and object when available; it does not record extension feature usage, page content, or request text. Salesforce single-page app navigation is included where the page exposes it. The control shows the event count; **Clear trail** removes the stored events immediately. If the browser does not expose session storage, the UI reports that the trail is unavailable.

## Manual verification checklist

1. Open Support Bundle from Monitor on Lightning record, Classic record, Setup, and non-record pages. Confirm generation completes, Salesforce page context appears when accessible, and the Page section is omitted when the current URL is an extension page.
2. Open the notepad editor, enter all three reproduction fields, close it, and confirm the notes appear in the preview and exports.
3. Confirm default preview masks record IDs, org ID, and username. Paste an email and a long token-like string into reproduction notes; confirm exports redact them.
4. Toggle each section off and confirm it is absent from both Markdown and JSON. Change redaction controls and regenerate to check the live settings.
5. Copy Markdown and download JSON. Confirm the JSON has `schemaVersion`, both exports contain the same included sections, and no Salesforce session or token data appears.
6. Leave activity tracking off, generate a bundle, and confirm it states tracking was disabled. Turn it on and navigate between Salesforce pages; confirm only those Salesforce navigations appear, never extension features, and the trail never exceeds 20. Clear the trail, close/reopen the browser, and confirm the session trail is empty.
7. Deny or simulate a failed data source and confirm other sections remain available with a reason for the failed item.
