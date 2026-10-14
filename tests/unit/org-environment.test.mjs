import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {orgEnvironment, environmentFromHost} from "../../addon/shared/org-environment.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {getItem: key => (data.has(key) ? data.get(key) : null)};
}

const key = (environment) => environment?.key ?? null;

describe("Org environment (page header chip)", () => {
  test("My Domain names Salesforce gives non-production orgs", () => {
    assert.equal(key(environmentFromHost("orgfarm-9cfb3f56eb-dev-ed.develop.my.salesforce.com")), "developer");
    assert.equal(key(environmentFromHost("acme-dev-ed.my.salesforce.com")), "developer");
    assert.equal(key(environmentFromHost("acme--uat.sandbox.my.salesforce.com")), "sandbox");
    assert.equal(key(environmentFromHost("acme--uat.my.salesforce.com")), "sandbox");
    assert.equal(key(environmentFromHost("site-force-1234.scratch.my.salesforce.com")), "scratch");
    assert.equal(environmentFromHost("acme.my.salesforce.com"), null, "a plain My Domain says nothing");
    assert.equal(environmentFromHost(""), null);
  });

  test("the cached Organization record decides when the host does not", () => {
    const host = "acme.my.salesforce.com";
    assert.equal(key(orgEnvironment(host, {local: memoryStorage({[host + "_isSandbox"]: "true"})})), "sandbox");
    assert.equal(key(orgEnvironment(host, {local: memoryStorage({[host + "_isSandbox"]: "false", [host + "_trialExpirationDate"]: "2026-12-01T00:00:00.000+0000"})})), "trial");
    assert.equal(key(orgEnvironment(host, {local: memoryStorage({[host + "_isSandbox"]: "false", [host + "_trialExpirationDate"]: "null"})})), "production");
    assert.equal(key(orgEnvironment(host, {
      local: memoryStorage({[host + "_isSandbox"]: "false", [host + "_trialExpirationDate"]: "null"}),
      session: memoryStorage({[host + "_orgInfo"]: JSON.stringify({OrganizationType: "Developer Edition"})})
    })), "developer", "a Developer Edition is never shown as production");
  });

  test("unknown stays unknown: no guess before the Organization record is cached", () => {
    assert.equal(orgEnvironment("acme.my.salesforce.com", {local: memoryStorage()}), null);
    assert.equal(orgEnvironment("acme.my.salesforce.com"), null);
    assert.equal(orgEnvironment(""), null);
    assert.equal(orgEnvironment("acme.my.salesforce.com", {session: memoryStorage({"acme.my.salesforce.com_orgInfo": "{not json"})}), null);
  });
});
