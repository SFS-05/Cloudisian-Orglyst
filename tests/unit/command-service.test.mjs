import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  routeQuestion, quickActions, contextResults, localResults, agentLink, agentBaseUrl, rememberRecent, extensionLink,
  salesforceLink, isQuestion, RESULT_GROUPS, MONITOR_FOCUS, CommandSearchService, soslTerm, PAGE_KINDS, detectPageContext,
  ERROR_CATEGORIES, SalesforceError
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const record = {kind: PAGE_KINDS.RECORD, recordId: "001000000000001AAA", objectApiName: "Account"};
const params = href => Object.fromEntries(new URL(href, "chrome-extension://x/").searchParams);

describe("Command: question routing", () => {
  test("access questions open Permission Analysis on the object or field", () => {
    const [object] = routeQuestion("Who can edit Account?", {host});
    assert.equal(object.group, RESULT_GROUPS.INTELLIGENCE);
    assert.deepEqual(params(object.href), {host, mode: "object", subject: "Account"});
    const [field] = routeQuestion("who has access to Account.AnnualRevenue", {host});
    assert.deepEqual(params(field.href), {host, mode: "field", subject: "Account.AnnualRevenue"});
    const [onPage] = routeQuestion("Who can edit this object?", {host, context: record});
    assert.equal(params(onPage.href).subject, "Account");
  });

  test("a system permission question opens the permission mode, not the object mode", () => {
    const [route] = routeQuestion("Who has Modify All Data?", {host});
    assert.deepEqual(params(route.href), {host, mode: "permission", subject: "ModifyAllData"});
  });

  test("why-questions about a person look the person up; about a flow they do not", () => {
    const [person] = routeQuestion("Why can't John edit Account?", {host});
    assert.deepEqual(params(person.href), {host, find: "John"});
    const flow = routeQuestion("Why does this Flow update Opportunity?", {host});
    assert.equal(flow.some(route => params(route.href || "x.html").find), false, "a flow is not a person");
    assert.equal(flow[0].label, "Open Flow Intelligence");
    const flowPage = {kind: PAGE_KINDS.FLOW, flowVersionId: "301000000000001AAA"};
    assert.equal(params(routeQuestion("Explain this flow", {host, context: flowPage})[0].href).flowId, "301000000000001AAA");
  });

  test("where-used, unused, everything-about and impact route to the evidence features", () => {
    const [used] = routeQuestion("Where is AnnualRevenue used?", {host, context: record});
    assert.deepEqual(params(used.href), {host, type: "CustomField", q: "Account.AnnualRevenue", tab: "Used By"});
    assert.match(routeQuestion("Show me unused fields.", {host})[0].href, /^likely-unused\.html/);
    const [about] = routeQuestion("Tell me everything about this object.", {host, context: record});
    assert.deepEqual(params(about.href), {host, type: "CustomObject", q: "Account"});
    const [impact] = routeQuestion("what is the impact of changing this", {host, context: record});
    assert.deepEqual(params(impact.href), {host, type: "CustomObject", q: "Account"});
    assert.match(impact.href, /^impact-analysis\.html/);
  });

  test("monitor questions open Monitor on the right view", () => {
    const focus = question => routeQuestion(question, {host}).find(route => route.action)?.action.focus;
    assert.equal(focus("What changed today?"), MONITOR_FOCUS.TIMELINE);
    assert.equal(focus("Are there any security changes?"), MONITOR_FOCUS.SECURITY);
    assert.equal(focus("Any high-impact permission changes?"), MONITOR_FOCUS.SECURITY);
    assert.equal(focus("Show recent Flow changes."), MONITOR_FOCUS.AUTOMATION);
    assert.equal(focus("What metadata changed recently?"), MONITOR_FOCUS.METADATA);
    assert.equal(focus("What needs attention?"), MONITOR_FOCUS.ATTENTION);
  });

  test("questions always offer the Agent; changes say the Agent confirms first", () => {
    const routes = routeQuestion("Create an Account named Acme.", {host});
    const agent = routes.find(route => route.group === RESULT_GROUPS.AGENT);
    assert.match(agent.detail, /asks before making it/);
    assert.equal(agent.href, "http://localhost:5173/#ask=Create%20an%20Account%20named%20Acme.");
    assert.equal(routeQuestion("Account", {host}).length, 0, "a plain name is a search, not a question");
    assert.equal(isQuestion("What fields does Account have?"), true);
    assert.equal(params(routeQuestion("What fields does Account have?", {host})[0].href).objectType, "Account");
  });

  test("without the Agent (store build), questions still route to features but never to the Agent", () => {
    const routes = routeQuestion("Who can edit Account?", {host, agent: false});
    assert.ok(routes.length > 0);
    assert.equal(routes.some(route => route.group === RESULT_GROUPS.AGENT), false);
    assert.equal(routeQuestion("Create an Account named Acme.", {host, agent: false}).length, 0);
  });

  test("routing never builds a link from an unsafe subject", () => {
    const routes = routeQuestion("Who can edit Account' OR Name != null?", {host});
    assert.equal(routes.some(route => route.group === RESULT_GROUPS.INTELLIGENCE), false);
  });
});

describe("Command: links, context and quick actions", () => {
  test("the Agent link carries the question in the fragment and only http(s) bases", () => {
    assert.equal(agentLink("What changed?", "https://agent.example.com/app?x=1"), "https://agent.example.com/app#ask=What%20changed%3F");
    assert.equal(agentBaseUrl("javascript:alert(1)"), "http://localhost:5173/");
    assert.equal(agentLink("", "http://localhost:5173/"), "http://localhost:5173/");
  });

  test("links stay on the extension or the org's own host", () => {
    assert.equal(extensionLink("inspect", {objectType: "Account", recordId: null}, host), `inspect.html?host=${host}&objectType=Account`);
    assert.equal(salesforceLink(host, "/lightning/setup/Profiles/home"), `https://${host}/lightning/setup/Profiles/home`);
    assert.equal(salesforceLink("evil.com/x", "/"), null);
    assert.equal(salesforceLink(host, "https://evil.com"), null);
  });

  test("quick actions follow the page: record, field, flow, user and home", () => {
    const keys = context => quickActions(context, {host}).map(action => action.key.replace("action:", ""));
    assert.deepEqual(keys(record), ["record-tools", "quick-edit", "inspect-record", "inspect-object", "inspect-fields", "my-access", "permissions", "dependencies", "impact", "explain"]);
    const field = detectPageContext(`https://${host}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/Region__c/view`);
    assert.deepEqual(keys(field), ["permissions", "used-by", "impact", "usage", "explain"]);
    assert.deepEqual(keys({kind: PAGE_KINDS.FLOW, flowVersionId: "301000000000001AAA"}), ["open-flow", "explain"]);
    assert.deepEqual(keys({kind: PAGE_KINDS.USER, userId: "005000000000001AAA"}), ["user-tools", "user-access", "user-activity", "user-risk", "explain"]);
    assert.deepEqual(keys({kind: PAGE_KINDS.HOME}), ["my-access", "changes", "unused", "my-user-tools"]);
    // The original record / user boxes open as tools views on the page's subject.
    assert.deepEqual(quickActions(record, {host})[0].action, {type: "tool", kind: "sobject", recordId: record.recordId, objectApiName: "Account"});
    assert.deepEqual(quickActions({kind: PAGE_KINDS.USER, userId: "005000000000001AAA"}, {host})[0].action,
      {type: "tool", kind: "users", userId: "005000000000001AAA"});
    const myAccess = quickActions(record, {host}).find(action => action.key === "action:my-access");
    assert.deepEqual(params(myAccess.href), {host, user: "me", tab: "records", record: record.recordId});
  });

  test("a custom object Id from Object Manager is never used as an API name", () => {
    const context = {kind: PAGE_KINDS.OBJECT, objectRef: "01I000000000001AAA"};
    assert.deepEqual(quickActions(context, {host}), []);
  });

  test("one-word searches read the open page: permissions, fields, flows", () => {
    assert.deepEqual(contextResults("permissions", {host, context: record}).map(item => item.label),
      ["Your access to this record", "Who can access Account"]);
    // "fields" on an Account record: Account's fields first, in Org Explorer 360, then Inspect.
    const fields = contextResults("fields", {host, context: record});
    assert.deepEqual(fields.map(item => item.label), ["Explore Account fields", "All Account fields"]);
    assert.deepEqual(fields[0].action, {type: "explore", component: {type: "CustomObject", q: "Account"}, tab: "Fields"});
    assert.deepEqual(contextResults("permissions", {host, context: {kind: PAGE_KINDS.HOME}}), []);
  });

  test("local results: intelligence, Setup pages and tools, instantly", () => {
    const setupLinks = [{label: "Profiles", link: "/lightning/setup/Profiles/home", section: "Users"},
      {label: "Bad", link: "javascript:alert(1)"}];
    const results = localResults("pro", {host, setupLinks});
    assert.equal(results.find(item => item.group === RESULT_GROUPS.SETUP).href, `https://${host}/lightning/setup/Profiles/home`);
    assert.equal(localResults("bad", {host, setupLinks}).length, 0, "only relative Setup paths are offered");
    assert.equal(localResults("flow", {host})[0].label, "Flow Intelligence");
    assert.equal(localResults("export", {host}).find(item => item.group === RESULT_GROUPS.TOOLS).label, "Data Export");
  });

  test("recent items are unique, newest first and bounded", () => {
    let recent = [];
    for (let index = 0; index < 10; index++) recent = rememberRecent(recent, {key: `k${index}`, label: `L${index}`, href: "x.html"});
    recent = rememberRecent(recent, {key: "k5", label: "L5", href: "x.html"});
    assert.equal(recent.length, 8);
    assert.equal(recent[0].key, "k5");
    assert.equal(recent.filter(item => item.key === "k5").length, 1);
  });
});

function fakeCapabilities({fail = {}} = {}) {
  const calls = [];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  return {
    calls,
    apiVersion: "66.0",
    describeGlobal: async () => guard("global", {sobjects: [
      {name: "Account", label: "Account", keyPrefix: "001", searchable: true},
      {name: "AccountContactRole", label: "Account Contact Role", keyPrefix: "02Z", searchable: false},
      {name: "Contact", label: "Contact", keyPrefix: "003", searchable: true},
      {name: "User", label: "User", keyPrefix: "005", searchable: true},
      {name: "Project__c", label: "Project", keyPrefix: "a01", searchable: true, custom: true}]}),
    describeObject: async name => guard(`describe:${name}`, {name,
      label: name,
      fields: [
        {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", updateable: true},
        {name: "Id", label: "Account ID", type: "id", updateable: false, permissionable: false},
        {name: "Region__c", label: "Region", type: "picklist", updateable: false, permissionable: true}]}),
    rest: async url => guard("sosl", {searchRecords: [{attributes: {type: "Account"}, Id: "001000000000002AAA", Name: "Acme"}], url}),
    searchUsers: async term => guard("users", {records: [{Id: "005000000000002AAA",
      Name: "John Smith",
      Username: "john@x.test",
      IsActive: false,
      Profile: {Name: "Sales"}}],
    term}),
    searchMetadataComponents: async (type, term) => guard(`meta:${type}`, {records: {
      Flow: [{DurableId: "300000000000001AAA", ApiName: "My_Flow", Label: "My Flow", ActiveVersionId: "301000000000001AAA", IsActive: true}],
      ApexClass: [{Id: "01p000000000001AAA", Name: "AccountService"}],
      ApexTrigger: [],
      PermissionSet: [{Id: "0PS000000000001AAA", Name: "Sales_Ops", Label: "Sales Ops", IsOwnedByProfile: false},
        {Id: "0PS000000000002AAA", Name: "X00e", Label: "Profile set", IsOwnedByProfile: true}],
      Profile: [],
      ValidationRule: [],
      LightningWebComponent: []
    }[type] || [],
    term}),
    query: async soql => guard("psg", {records: [{Id: "0PG000000000001AAA", MasterLabel: "Sales Bundle", Status: "Updated"}], soql})
  };
}

describe("Command: Salesforce search", () => {
  test("a short term only searches objects; a longer one searches every group", () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    assert.deepEqual(service.plan("ac").map(([group]) => group), [RESULT_GROUPS.OBJECTS]);
    assert.deepEqual(service.plan("acme").map(([group]) => group), [RESULT_GROUPS.OBJECTS, RESULT_GROUPS.RECORDS, RESULT_GROUPS.USERS,
      RESULT_GROUPS.FLOWS, RESULT_GROUPS.APEX, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA]);
    assert.deepEqual(service.plan("Who can edit Account?").map(([group]) => group), [RESULT_GROUPS.OBJECTS], "questions are routed, not searched");
  });

  test("groups arrive one by one with links into the existing features", async () => {
    const capabilities = fakeCapabilities();
    const service = new CommandSearchService({capabilities, host});
    const arrived = [];
    const results = await service.search("acme", {onGroup: group => arrived.push(group)});
    assert.equal(arrived.length, 7);
    const by = group => results.find(result => result.group === group).items;
    assert.equal(by(RESULT_GROUPS.RECORDS)[0].href, `https://${host}/001000000000002AAA`);
    assert.equal(by(RESULT_GROUPS.USERS)[0].detail, "john@x.test · Sales · inactive");
    assert.deepEqual(params(by(RESULT_GROUPS.USERS)[0].href), {host, user: "005000000000002AAA"});
    assert.deepEqual(by(RESULT_GROUPS.USERS)[0].alt[0].action, {type: "tool", kind: "users", userId: "005000000000002AAA"}, "user tools");
    assert.deepEqual(by(RESULT_GROUPS.RECORDS)[0].alt[0].action, {type: "record360", recordId: "001000000000002AAA", objectApiName: "Account"},
      "Record 360 first");
    assert.deepEqual(by(RESULT_GROUPS.RECORDS)[0].alt[1].action.type, "preview", "record preview");
    assert.deepEqual(by(RESULT_GROUPS.RECORDS)[0].alt[2].action,
      {type: "tool", kind: "sobject", recordId: "001000000000002AAA", objectApiName: "Account"}, "record tools");
    assert.deepEqual(params(by(RESULT_GROUPS.FLOWS)[0].href), {host, flowId: "301000000000001AAA", flowDefId: "300000000000001AAA"});
    assert.deepEqual(by(RESULT_GROUPS.PERMISSIONS).map(item => item.label), ["Sales Ops", "Sales Bundle"], "profile-owned sets are left out");
    assert.match(by(RESULT_GROUPS.METADATA).at(-1).label, /Search "acme" in Metadata 360/);
  });

  test("records are searched only in searchable objects, with SOSL escaped", async () => {
    let url = null;
    const capabilities = {...fakeCapabilities(),
      rest: async value => {
        url = decodeURIComponent(value);
        return {searchRecords: []};
      }};
    await new CommandSearchService({capabilities, host}).records("Acme & Co", {kind: PAGE_KINDS.RECORD, objectApiName: "Project__c"});
    assert.match(url, /FIND \{Acme \\& Co\*\} IN NAME FIELDS RETURNING Project__c\(Id, Name LIMIT 3\), Account\(Id, Name LIMIT 3\), Contact/);
    assert.equal(url.includes("Opportunity"), false, "not searchable in this org");
    assert.equal(soslTerm("a"), null);
    assert.equal(soslTerm("{x}"), "\\{x\\}*");
  });

  test("Object.Field and the page's object find fields; an Id opens the record", async () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const [[, fields]] = service.plan("Account.ann");
    const items = await fields();
    assert.deepEqual(items.map(item => item.label), ["Account.AnnualRevenue"]);
    const onPage = await service.plan("fields", record)[0][1]();
    assert.equal(onPage.length, 3);
    assert.match(onPage.find(item => item.label === "Account.Region__c").detail, /read-only for you/, "field-level security");
    assert.doesNotMatch(onPage.find(item => item.label === "Account.Id").detail, /read-only for you/, "system fields are never editable");
    const [[group, byId]] = service.plan("001000000000009AAA");
    assert.equal(group, RESULT_GROUPS.RECORDS);
    assert.equal((await byId())[0].detail, "Account record");
  });

  test("a failed group reports why and does not hide the others", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to users");
    const service = new CommandSearchService({capabilities: fakeCapabilities({fail: {users: denied}}), host});
    const results = await service.search("acme");
    const users = results.find(result => result.group === RESULT_GROUPS.USERS);
    assert.equal(users.error.message, "No access to users");
    assert.equal(results.find(result => result.group === RESULT_GROUPS.FLOWS).items.length, 1);
  });

  test("a cancelled search reports nothing", async () => {
    const controller = new AbortController();
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const arrived = [];
    const pending = service.search("acme", {signal: controller.signal, onGroup: group => arrived.push(group)});
    controller.abort();
    await pending;
    assert.deepEqual(arrived, []);
  });
});
