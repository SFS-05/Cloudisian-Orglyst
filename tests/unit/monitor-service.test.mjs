import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  MonitorService, needsAttention, buildTimeline, auditTarget, SIGNALS, MONITOR_FOCUS, ERROR_CATEGORIES, SalesforceError,
  analyzeLogins, healthRating, routeQuestion
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const NOW = Date.parse("2026-09-29T12:00:00Z");
const hoursAgo = hours => new Date(NOW - (hours * 3_600_000)).toISOString();

function fakeCapabilities({fail = {}, flowsWithoutAudit = false} = {}) {
  const calls = [];
  const matchers = [
    ["audit", /FROM SetupAuditTrail/, () => [
      {Id: "0Ym1",
        CreatedDate: hoursAgo(1),
        Action: "changedFlow",
        Section: "Flows",
        Display: "Changed flow Opportunity_Auto_Update",
        CreatedBy: {Name: "Ada Admin"}},
      {Id: "0Ym2",
        CreatedDate: hoursAgo(3),
        Action: "PermSetAssign",
        Section: "Manage Users",
        Display: "Permission set Sales_Operations: assigned to Jane",
        CreatedBy: {Name: "Ada Admin"}},
      {Id: "0Ym3", CreatedDate: hoursAgo(30), Action: "deletedcf", Section: "Customize Accounts", Display: "Deleted custom field Old__c"}]],
    ["count", /COUNT_DISTINCT/, soql => [{total: /ModifyAllData/.test(soql) ? 2 : 1}]],
    ["grants", /FROM PermissionSetAssignment WHERE SystemModstamp/, () => [
      {Id: "0Pa1",
        AssigneeId: "005A",
        Assignee: {Name: "Jane Rep"},
        PermissionSet: {Label: "Admin Lite",
          IsOwnedByProfile: false,
          PermissionsModifyAllData: true,
          PermissionsViewAllData: true},
        SystemModstamp: hoursAgo(5)}]],
    ["changedSets", /FROM PermissionSet WHERE LastModifiedDate/, () => [
      {Id: "0PS1", Name: "Admin_Lite", Label: "Admin Lite", IsOwnedByProfile: false, PermissionsModifyAllData: true, LastModifiedDate: hoursAgo(6)}]],
    ["flowsAudit", /FROM FlowDefinitionView .*LastModifiedDate|LastModifiedDate, LastModifiedBy FROM FlowDefinitionView/, () => {
      if (flowsWithoutAudit) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "No such column 'LastModifiedDate'");
      return [
        {DurableId: "300A",
          ApiName: "Opportunity_Auto_Update",
          Label: "Opportunity Auto Update",
          IsActive: true,
          TriggerType: "RecordAfterSave",
          TriggerObjectOrEventLabel: "Opportunity",
          ActiveVersionId: "301A",
          LastModifiedDate: hoursAgo(1),
          LastModifiedBy: "Ada Admin"},
        {DurableId: "300B",
          ApiName: "Opp_Stage",
          Label: "Opp Stage",
          IsActive: true,
          TriggerType: "RecordAfterSave",
          TriggerObjectOrEventLabel: "Opportunity",
          ActiveVersionId: "301B",
          LastModifiedDate: hoursAgo(400)},
        {DurableId: "300C", ApiName: "Old_Flow", Label: "Old Flow", IsActive: false, LatestVersionId: "301C", LastModifiedDate: hoursAgo(500)}];
    }],
    ["flows", /FROM FlowDefinitionView WHERE IsTemplate/, () => [
      {DurableId: "300A", ApiName: "Opportunity_Auto_Update", Label: "Opportunity Auto Update", IsActive: true},
      {DurableId: "300C", ApiName: "Old_Flow", Label: "Old Flow", IsActive: false}]],
    ["jobs", /FROM AsyncApexJob/, () => [{Id: "707A",
      JobType: "BatchApex",
      Status: "Failed",
      ExtendedStatus: "First error: x",
      ApexClass: {Name: "NightlyBatch"},
      CreatedDate: hoursAgo(10)}]],
    ["apexClasses", /FROM ApexClass WHERE/, () => [{Id: "01pA",
      Name: "AccountService",
      CreatedDate: hoursAgo(400),
      LastModifiedDate: hoursAgo(20),
      LastModifiedBy: {Name: "Dev"}}]],
    ["apexTriggers", /FROM ApexTrigger WHERE/, () => []],
    ["customFields", /FROM CustomField WHERE/, () => [
      {Id: "00NA", DeveloperName: "Region", TableEnumOrId: "Account", CreatedDate: hoursAgo(26), LastModifiedDate: hoursAgo(26)},
      {Id: "00NB", DeveloperName: "Budget", TableEnumOrId: "01I000000000001AAA", CreatedDate: hoursAgo(400), LastModifiedDate: hoursAgo(2)}]],
    ["customObjects", /FROM CustomObject WHERE Id IN/, () => [{Id: "01I000000000001AAA", DeveloperName: "Project"}]],
    ["validationRules", /FROM ValidationRule WHERE/, () => []],
    ["permissionSets", /FROM PermissionSet WHERE IsOwnedByProfile = false/, () => []],
    ["groups", /FROM PermissionSetGroup WHERE/, () => []],
    ["healthRisks", /FROM SecurityHealthCheckRisks/, () => [
      {RiskType: "MEDIUM_RISK", Setting: "Minimum password length", SettingGroup: "Password Policies", OrgValue: "8", StandardValue: "12"},
      {RiskType: "HIGH_RISK", Setting: "Require HttpOnly attribute", SettingGroup: "Session Settings", OrgValue: "false", StandardValue: "true"},
      {RiskType: "MEETS_STANDARD", Setting: "Lock sessions to IP", SettingGroup: "Session Settings", OrgValue: "true", StandardValue: "true"}]],
    ["healthScore", /FROM SecurityHealthCheck\b/, () => [{Score: "62.4"}]],
    ["logins", /FROM LoginHistory/, () => [
      ...Array.from({length: 6}, (_, index) => ({UserId: "005A", LoginTime: hoursAgo(10 + index), Status: "Invalid Password", SourceIp: "10.0.0.1"})),
      {UserId: "005B", LoginTime: hoursAgo(72), Status: "Success", SourceIp: "1.1.1.1", CountryIso: "US"},
      {UserId: "005B", LoginTime: hoursAgo(2), Status: "Success", SourceIp: "2.2.2.2", CountryIso: "FR"}]],
    ["userNames", /SELECT Id, Name FROM User WHERE Id IN/, () => []]
  ];
  return {
    calls,
    apiVersion: "66.0",
    query: async (soql, options = {}) => {
      const match = matchers.find(([, pattern]) => pattern.test(soql));
      if (!match) throw new Error(`unexpected query ${soql}`);
      const [key, , rows] = match;
      calls.push({key, tooling: Boolean(options.tooling), allPages: Boolean(options.allPages)});
      if (fail[key]) throw fail[key];
      return {records: rows(soql)};
    },
    rest: async url => {
      calls.push({key: "limits", url});
      if (fail.limits) throw fail.limits;
      return {DailyApiRequests: {Max: 100000, Remaining: 12000}, DataStorageMB: {Max: 1000, Remaining: 500}, FileStorageMB: {Max: 0, Remaining: 0}};
    }
  };
}

const service = options => new MonitorService({capabilities: fakeCapabilities(options), host, now: () => NOW, repository: options?.repository});

describe("Monitor: sources", () => {
  test("Setup Audit Trail becomes events, with deletions flagged", async () => {
    const audit = await service().load("audit");
    assert.equal(audit.events.length, 3);
    assert.equal(audit.events[2].deleted, true);
    assert.equal(audit.retrievedAt, NOW);
  });

  test("changed metadata: created vs modified, custom object names resolved, sources reported", async () => {
    const metadata = await service().load("metadata");
    const byName = Object.fromEntries(metadata.items.map(item => [item.name, item]));
    assert.equal(byName["Account.Region__c"].change, "Created");
    assert.equal(byName["Project__c.Budget__c"].change, "Modified");
    assert.equal(byName.AccountService.type, "Apex class");
    assert.match(byName.AccountService.href, /^metadata-360\.html\?.*type=ApexClass/);
    assert.equal(metadata.items[0].name, "Project__c.Budget__c", "newest first");
    assert.equal(metadata.sources.every(source => source.available), true);
  });

  test("security: holders counted per permission, recent grants and changed sets with evidence", async () => {
    const security = await service().load("security");
    assert.equal(security.holders.find(item => item.permission === "Modify All Data").users, 2);
    assert.deepEqual(security.recentGrants[0].permissions, ["Modify All Data", "View All Data"]);
    assert.equal(security.recentGrants[0].source, "Permission set: Admin Lite");
    assert.equal(security.changedSets[0].name, "Admin Lite");
  });

  test("automation: flow totals, recent changes, shared triggers and failed Apex jobs; flow failures are unavailable", async () => {
    const automation = await service().load("automation");
    assert.deepEqual([automation.flows.total, automation.flows.active, automation.flows.inactive], [3, 2, 1]);
    assert.deepEqual(automation.flows.recent.map(flow => flow.name), ["Opportunity Auto Update"]);
    assert.equal(automation.flows.sharedTriggers[0].count, 2);
    assert.equal(automation.failedJobs[0].name, "NightlyBatch");
    assert.equal(automation.flowFailures.available, false);
    assert.match(automation.flowFailures.reason, /Event Monitoring/);
  });

  test("without audit fields on flows, totals still load and recent changes say why they are missing", async () => {
    const automation = await service({flowsWithoutAudit: true}).load("automation");
    assert.equal(automation.flows.total, 2);
    assert.equal(automation.flows.recent, null);
    assert.match(automation.flows.recentReason, /LastModifiedDate/);
  });

  test("limits become meters; a limit Salesforce does not report is left out, not guessed", async () => {
    const limits = await service().load("limits");
    assert.deepEqual(limits.api, {used: 88000, max: 100000, remaining: 12000, percent: 88});
    assert.equal(limits.fileStorage, null);
  });

  test("a forbidden source is reported as unavailable, never as zero", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Requires View Setup and Configuration");
    const monitor = service({fail: {grants: denied, jobs: denied}});
    const security = await monitor.load("security");
    assert.equal(security.recentGrants, null);
    assert.equal(security.recentGrantsReason, "Requires View Setup and Configuration");
    const automation = await monitor.load("automation");
    assert.equal(automation.failedJobs, null);
    await assert.rejects(service({fail: {audit: denied}}).load("audit"), /View Setup/);
  });

  test("sections are cached for the session and reload on refresh", async () => {
    const capabilities = fakeCapabilities();
    const monitor = new MonitorService({capabilities, host, now: () => NOW});
    await monitor.load("limits");
    await monitor.load("limits");
    assert.equal(capabilities.calls.filter(call => call.key === "limits").length, 1);
    await monitor.load("limits", {forceRefresh: true});
    assert.equal(capabilities.calls.filter(call => call.key === "limits").length, 2);
    assert.throws(() => monitor.load("nope"), /Unknown Monitor section/);
  });

  test("the last Likely Unused scan is read from this browser, or reported as not run", async () => {
    const repository = {
      getSnapshot: async id => (id === `likely-unused:${host}` ? {retrievedAt: NOW - 86_400_000, componentKeys: ["a", "b", "c"]} : null),
      getAnalysisResult: async id => ({"likely-unused:a": {conclusion: "Likely Unused"},
        "likely-unused:b": {conclusion: "Referenced"},
        "likely-unused:c": {conclusion: "Possibly Unused"}})[id],
      getComponent: async key => ({a: {type: "CustomField", apiName: "Account.Legacy__c", id: "00N000000000001", label: "Legacy"},
        b: {type: "ApexClass", apiName: "OrderService", id: "01p000000000001"},
        c: {type: "ApexClass", apiName: "OldService", id: "01p000000000002", label: null}})[key]
    };
    const unused = await service({repository}).load("unused");
    assert.deepEqual(unused.counts, {"Likely Unused": 1, "Referenced": 1, "Possibly Unused": 1});
    // The unused ones (not the referenced one), each with its own Metadata 360 page: fields by API name, Apex by Id.
    assert.deepEqual(unused.samples.map(item => [item.name, item.conclusion, item.href]), [
      ["Legacy", "Likely Unused", `metadata-360.html?host=${host}&type=CustomField&q=Account.Legacy__c`],
      ["OldService", "Possibly Unused", `metadata-360.html?host=${host}&type=ApexClass&q=01p000000000002`]]);
    const none = await service({repository: {getSnapshot: async () => null}}).load("unused");
    assert.equal(none.scanned, false);
    assert.match(none.reason, /No Likely Unused scan/);
  });
});

describe("Monitor: security health", () => {
  test("Health Check: Salesforce's score and rating, risky settings first, and where to fix them", async () => {
    const health = await service().load("health");
    assert.equal(health.score, 62);
    assert.equal(health.rating, "Poor");
    assert.deepEqual(health.counts, {HIGH_RISK: 1, MEDIUM_RISK: 1, LOW_RISK: 0, MEETS_STANDARD: 1});
    assert.deepEqual(health.risks.map(risk => risk.risk), ["HIGH_RISK", "MEDIUM_RISK"], "settings meeting the baseline are not listed");
    assert.equal(health.risks[0].orgValue, "false");
    assert.equal(health.href, `https://${host}/lightning/setup/HealthCheck/home`);
    assert.deepEqual([90, 80, 70, 55, 54].map(healthRating), ["Excellent", "Very Good", "Good", "Poor", "Very Poor"]);
  });

  test("Health Check that this user cannot read is unavailable, not a score of zero", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "View Health Check permission required");
    await assert.rejects(service({fail: {healthScore: denied, healthRisks: denied}}).load("health"), /View Health Check/);
    const partial = await service({fail: {healthRisks: denied}}).load("health");
    assert.equal(partial.score, 62);
    assert.equal(partial.risks, null);
    assert.match(partial.risksReason, /View Health Check/);
  });

  test("logins: repeated failures, and IPs or countries new for a user within the window", async () => {
    const logins = await service().load("logins");
    assert.equal(logins.failed, 6);
    assert.deepEqual(logins.repeatedFailures.map(item => [item.userId, item.count]), [["005A", 6]]);
    assert.deepEqual(logins.newCountries.map(item => [item.userId, item.country]), [["005B", "FR"]]);
    assert.deepEqual(logins.newIps.map(item => item.ip), ["2.2.2.2"]);
    assert.equal(logins.failureReasons[0].reason, "Invalid Password");
    assert.match(logins.newCountries[0].href, /permission-analysis\.html\?.*tab=activity/);
  });

  test("a user's first login in the window is not 'new'; night logins use the given clock", () => {
    const rows = [{UserId: "005C", LoginTime: hoursAgo(1), Status: "Success", SourceIp: "9.9.9.9", CountryIso: "DE"}];
    const analysis = analyzeLogins(rows, {now: NOW, timeZoneHour: () => 3});
    assert.deepEqual(analysis.newIps, []);
    assert.deepEqual(analysis.newCountries, []);
    assert.equal(analysis.nightLogins, 1);
    assert.equal(analyzeLogins(rows, {now: NOW, timeZoneHour: () => 14}).nightLogins, 0);
  });

  test("health and logins add evidence-backed attention items; questions route to them", async () => {
    const monitor = service();
    const [health, logins] = await Promise.all([monitor.load("health"), monitor.load("logins")]);
    const items = needsAttention({health, logins}, {host});
    assert.deepEqual(items.map(item => item.key), ["health:high", "health:score", "logins:failures", "logins:countries"]);
    assert.equal(items[0].signal, SIGNALS.HIGH_IMPACT);
    assert.equal(items[1].title, "Health Check score 62% (Poor)");
    assert.equal(items[3].signal, SIGNALS.DETECTED);
    assert.ok(items.every(item => item.evidence));
    const focus = question => routeQuestion(question, {host}).find(route => route.action)?.action.focus;
    assert.equal(focus("Any failed logins?"), MONITOR_FOCUS.HEALTH);
    assert.equal(focus("What is our health check score?"), MONITOR_FOCUS.HEALTH);
  });
});

describe("Monitor: needs attention and timeline", () => {
  test("needs attention is evidence-backed, uses neutral signals and is ordered by weight", async () => {
    const monitor = service({repository: {getSnapshot: async () => ({retrievedAt: NOW, componentKeys: ["a"]}),
      getAnalysisResult: async () => ({conclusion: "Likely Unused"}),
      getComponent: async () => ({type: "ApexClass", apiName: "OldService", id: "01p000000000002"})}});
    const [limits, security, automation, audit, unused] = await Promise.all(["limits", "security", "automation", "audit", "unused"]
      .map(section => monitor.load(section)));
    const items = needsAttention({limits, security, automation, audit, unused}, {host});
    assert.deepEqual(items.map(item => item.key),
      ["limit:api", "security:grants", "unused", "automation:jobs", "security:sets", "automation:flows", "audit:permissions"]);
    assert.equal(items[0].signal, SIGNALS.REVIEW, "88% is worth a review, not an alarm");
    assert.ok(items.every(item => item.evidence && (item.href || item.action)));
    assert.equal(items.find(item => item.key === "security:grants").title, "1 user gained or changed high-impact access");
    assert.equal(items.find(item => item.key === "security:grants").action.focus, MONITOR_FOCUS.SECURITY);
    assert.ok(items.every(item => Object.values(SIGNALS).includes(item.signal)));
  });

  test("nothing loaded means nothing claimed", () => {
    assert.deepEqual(needsAttention({}, {host}), []);
    assert.deepEqual(needsAttention({limits: {api: {used: 10, max: 100, percent: 10}}}, {host}), []);
  });

  test("the timeline groups Setup Audit Trail events by day, each with evidence and where to open it", async () => {
    const audit = await service().load("audit");
    const days = buildTimeline(audit, null, {host, now: NOW});
    assert.deepEqual(days.map(day => day.label), ["Today", "Yesterday"]);
    const [flowChange, permissionChange] = days[0].events;
    assert.equal(flowChange.change, "Changed flow Opportunity_Auto_Update");
    assert.equal(flowChange.open.label, "Flow Intelligence");
    assert.equal(permissionChange.open.label, "Permission Analysis");
    assert.equal(flowChange.evidence, "Setup Audit Trail");
  });

  test("without the audit trail, changed metadata still gives a timeline", async () => {
    const metadata = await service().load("metadata");
    const days = buildTimeline(null, metadata, {host, now: NOW});
    assert.equal(days[0].label, "Today");
    assert.equal(days[0].events[0].component, "Project__c.Budget__c");
    assert.equal(days[0].events[0].evidence, "LastModifiedDate");
  });

  test("audit sections open the matching feature, or Salesforce's own audit trail", () => {
    assert.equal(auditTarget("Apex Class", host).label, "Metadata 360");
    assert.equal(auditTarget("Profiles", host).label, "Permission Analysis");
    assert.equal(auditTarget("Company Profile", host).label, "Setup Audit Trail", "company settings are not a user profile");
    assert.equal(auditTarget("Email Administration", host).href, `https://${host}/lightning/setup/SecurityEvents/home`);
  });
});
