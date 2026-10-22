import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {appendSupportBreadcrumb, finalSafetyScan, formatSupportBundleMarkdown, isSalesforcePageUrl, maskSalesforceId, safetyScanSupportText, supportBundleSettings, supportPageContext, sanitizeSupportUrl} from "../../addon/shared/support-bundle.js";
import {buildSupportPdf, filterSupportBundleSections, supportBundleCsv, supportBundleJson, supportBundleRedactionState} from "../../addon/shared/support-bundle-export.js";

describe("Support Bundle privacy helpers", () => {
  test("URL sanitizer keeps host and path and drops query/hash by default", () => {
    assert.equal(sanitizeSupportUrl("https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view?foo=private#email"),
      "https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view");
    assert.equal(sanitizeSupportUrl("https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view?tab=details", ["tab"]),
      "https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view?tab=details");
  });
  test("URL context parses Salesforce page kind, object and record ID", () => {
    assert.deepEqual(supportPageContext("https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view?token=secret"), {
      url: "https://acme.my.salesforce.com/lightning/r/Account/001000000000001AAA/view",
      pageType: "Lightning",
      objectApiName: "Account",
      recordId: "001000000000001AAA"
    });
    assert.equal(isSalesforcePageUrl("chrome-extension://hlnllnbpgeknakblhgmjjlhpofogkeki/dependencies-explorer.html"), false);
    assert.equal(isSalesforcePageUrl("https://acme.my.salesforce.com/lightning/home"), true);
  });
  test("ID mask retains only the key prefix; final scan masks emails and secret-like strings", () => {
    assert.equal(maskSalesforceId("001000000000001AAA"), "001***************");
    assert.equal(safetyScanSupportText("Email me at dev@example.com or call +1 415-555-0199 token=abcdefghijklmnopqrstuvwxyz0123456789"),
      "Email me at [REDACTED EMAIL] or call [REDACTED PHONE] token=[REDACTED SECRET]");
  });
  test("breadcrumb ring buffer keeps the newest 20 metadata events", () => {
    let events = [];
    for (let index = 0; index < 25; index += 1) events = appendSupportBreadcrumb(events, {at: String(index), type: "navigation"});
    assert.equal(events.length, 20);
    assert.equal(events[0].at, "5");
    assert.equal(events.at(-1).at, "24");
  });
  test("sensitive-text redaction and masking filters are off by default", () => {
    const settings = supportBundleSettings({getItem: () => null});
    assert.deepEqual(settings, {tracking: false, redact: false, maskRecordIds: false, maskOrgId: false, maskUsername: false});
  });
});

describe("Support Bundle report exports", () => {
  const bundle = {
    schemaVersion: "1.0",
    generatedAt: "2026-10-22T12:00:00.000Z",
    redactionApplied: true,
    sections: {
      org: {label: "Org", included: true, data: {instance: "Example Org", note: "line one, line two\nquoted \"text\""}},
      notes: {label: "Reproduction notes", included: true, data: {steps: "=HYPERLINK(\"https://example.com\")"}}
    }
  };

  test("include filters apply to exports without mutating the collected report", () => {
    const selected = filterSupportBundleSections(bundle, {org: true, notes: false});
    assert.deepEqual(Object.keys(selected.sections), ["org"]);
    assert.deepEqual(Object.keys(bundle.sections), ["org", "notes"]);
    assert.equal(selected.sections.org.included, true);
  });

  test("CSV quotes commas, line breaks and quotes, and neutralizes spreadsheet formulas", () => {
    const csv = supportBundleCsv(filterSupportBundleSections(bundle, {org: true, notes: true}));
    assert.ok(csv.startsWith("\uFEFF\"Section / Field\",\"Value\""));
    assert.ok(csv.includes('"line one, line two\nquoted ""text"""'));
    assert.ok(csv.includes("'=HYPERLINK"));
  });

  test("JSON remains parseable and honors the same section selection", () => {
    const json = supportBundleJson(filterSupportBundleSections(bundle, {org: false, notes: true}), finalSafetyScan);
    const parsed = JSON.parse(json);
    assert.deepEqual(Object.keys(parsed.sections), ["notes"]);
    assert.equal(parsed.sections.notes.included, true);
  });

  test("redaction flags reflect selected filters and sensitive text is masked only when selected", () => {
    assert.deepEqual(supportBundleRedactionState({}), {
      redactionApplied: false,
      redactionOptions: {sensitiveTextMasked: false, recordIdsMasked: false, orgIdMasked: false, usernameMasked: false}
    });
    assert.equal(supportBundleRedactionState({maskOrgId: true}).redactionApplied, true);
    const report = {schemaVersion: "1.0",
      generatedAt: "now",
      redactionApplied: false,
      redactionOptions: {sensitiveTextMasked: false},
      sections: {org: {label: "Org", included: true, data: {instance: "acme.my.salesforce.com"}},
        user: {label: "User", included: true, data: {username: "admin@example.com"}}}};
    assert.match(supportBundleJson(report, finalSafetyScan), /admin@example\.com/);
    assert.match(formatSupportBundleMarkdown(report), /admin@example\.com/);
    report.redactionOptions.sensitiveTextMasked = true;
    report.redactionApplied = true;
    assert.match(supportBundleJson(report, finalSafetyScan), /\[REDACTED EMAIL\]/);
    assert.match(supportBundleJson(report, finalSafetyScan), /acme\.my\.salesforce\.com/);
    assert.match(formatSupportBundleMarkdown(report), /\[REDACTED EMAIL\]/);
    assert.match(formatSupportBundleMarkdown(report), /acme\.my\.salesforce\.com/);
  });

  test("PDF output has a valid cross-reference pointer and only renders included sections", () => {
    const selected = filterSupportBundleSections(bundle, {org: true, notes: false});
    const markdown = `# Orglyst Support Bundle\n\n## ${selected.sections.org.label}\n\n- instance: ${selected.sections.org.data.instance}`;
    const pdf = buildSupportPdf(markdown);
    assert.ok(pdf.startsWith("%PDF-1.4\n"));
    assert.ok(pdf.includes("Orglyst Support Bundle"));
    assert.ok(pdf.includes("Example Org"));
    assert.ok(!pdf.includes("Reproduction notes"));
    const xrefOffset = Number(pdf.match(/startxref\n(\d+)\n%%EOF$/)?.[1]);
    assert.equal(pdf.slice(xrefOffset, xrefOffset + 4), "xref");
    const xrefLines = pdf.slice(xrefOffset).split("\n");
    const objectCount = Number(xrefLines[1].split(" ")[1]);
    for (let id = 1; id < objectCount; id += 1) {
      const offset = Number(xrefLines[id + 2].slice(0, 10));
      assert.ok(pdf.startsWith(`${id} 0 obj`, offset), `xref entry ${id} points to its object`);
    }
  });
});
