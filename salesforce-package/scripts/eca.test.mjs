import assert from "node:assert/strict";
import { test } from "node:test";

import { installUrl, prepareApp, readTag, sameOrg, setTag, validNamespace } from "./eca.mjs";

const HUB = "00DgL00000Q6QqTUAV";
const HUB15 = HUB.slice(0, 15);

const eca = (extra = "") => `<?xml version="1.0" encoding="UTF-8"?>
<ExternalClientApplication xmlns="http://soap.sforce.com/2006/04/metadata">
    <contactEmail>owner@example.com</contactEmail>
    <distributionState>Local</distributionState>
    <isProtected>false</isProtected>
    <label>Inspector AI</label>${extra}
</ExternalClientApplication>
`;

const oauth = (link = `${HUB15}:888gL000000AbCd`, app = "Inspector_AI") => `<?xml version="1.0" encoding="UTF-8"?>
<ExtlClntAppOauthSettings xmlns="http://soap.sforce.com/2006/04/metadata">
    <commaSeparatedOauthScopes>MCPApi, RefreshToken</commaSeparatedOauthScopes>
    <externalClientApplication>${app}</externalClientApplication>
    <label>${app}_oauth</label>${link === null ? "" : `\n    <oauthLink>${link}</oauthLink>`}
</ExtlClntAppOauthSettings>
`;

const prepare = (overrides = {}) =>
  prepareApp({ app: "Inspector_AI", ecaXml: eca(), oauthXml: oauth(), devHubOrgId: HUB, ...overrides });

test("a local app from the Dev Hub becomes packageable", () => {
  const { problems, changes, eca: out } = prepare();
  assert.deepEqual(problems, []);
  assert.equal(readTag(out, "distributionState"), "Packaged");
  assert.equal(readTag(out, "orgScopedExternalApp"), `${HUB15}:Inspector_AI`);
  assert.equal(changes.length, 2);
  assert.match(out, /<\/ExternalClientApplication>\n$/);
});

test("an already packaged app needs no changes", () => {
  const ready = setTag(eca(`\n    <orgScopedExternalApp>${HUB15}:Inspector_AI</orgScopedExternalApp>`), "distributionState", "Packaged");
  const { problems, changes, eca: out } = prepare({ ecaXml: ready });
  assert.deepEqual(problems, []);
  assert.deepEqual(changes, []);
  assert.equal(out, ready);
});

test("no oauthLink stops: it cannot be typed in, and packaging without it breaks installs", () => {
  const { problems, changes, eca: out } = prepare({ oauthXml: oauth(null) });
  assert.match(problems.join(" "), /no valid oauthLink/);
  assert.deepEqual(changes, []);
  assert.equal(out, eca(), "nothing is changed when packaging must stop");
});

test("an app from another org stops", () => {
  const { problems } = prepare({ oauthXml: oauth("00D5g000000XyZ1:888gL000000AbCd") });
  assert.match(problems.join(" "), /not the Dev Hub/);
  const scoped = eca("\n    <orgScopedExternalApp>00D5g000000XyZ1:Inspector_AI</orgScopedExternalApp>");
  assert.match(prepare({ ecaXml: scoped }).problems.join(" "), /must be 00DgL00000Q6QqT:Inspector_AI/);
});

test("OAuth settings of a different app stop", () => {
  const { problems } = prepare({ oauthXml: oauth(undefined, "Other_App") });
  assert.match(problems.join(" "), /belongs to another app/);
});

test("missing files and bad names stop", () => {
  assert.match(prepare({ oauthXml: null }).problems.join(" "), /No OAuth settings/);
  assert.match(prepare({ app: "bad name" }).problems.join(" "), /not an app API name/);
  assert.match(prepare({ devHubOrgId: "nope" }).problems.join(" "), /Dev Hub org ID/);
});

test("org IDs match on 15 characters", () => {
  assert.ok(sameOrg(HUB, HUB15));
  assert.ok(!sameOrg(HUB, "00D5g000000XyZ1"));
  assert.ok(!sameOrg("x", "x"));
});

test("namespace prefixes follow Salesforce's rules", () => {
  for (const ok of ["inspectorai", "Insp_AI", "a1"]) assert.ok(validNamespace(ok), ok);
  for (const bad of ["", "1abc", "has space", "double__under", "trailing_", "sixteencharsxxxx"]) {
    assert.ok(!validNamespace(bad), bad);
  }
});

test("install links point at Salesforce's installer only", () => {
  assert.equal(
    installUrl("04tgL0000000AbCdEF"),
    "https://login.salesforce.com/packaging/installPackage.apexp?p0=04tgL0000000AbCdEF",
  );
  assert.match(installUrl("04tgL0000000AbC", true), /^https:\/\/test\.salesforce\.com\//);
  assert.throws(() => installUrl("001000000000001"));
});
