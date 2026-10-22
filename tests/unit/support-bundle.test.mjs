import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {appendSupportBreadcrumb, isSalesforcePageUrl, maskSalesforceId, safetyScanSupportText, supportPageContext, sanitizeSupportUrl} from "../../addon/shared/support-bundle.js";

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
});
