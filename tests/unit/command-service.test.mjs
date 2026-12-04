import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  routeQuestion, quickActions, contextResults, localResults, agentLink, agentBaseUrl, rememberRecent, extensionLink,
  salesforceLink, isQuestion, RESULT_GROUPS, MONITOR_FOCUS, CommandSearchService, soslTerm, PAGE_KINDS, detectPageContext,
  ERROR_CATEGORIES, SalesforceError, SEARCH_FILTERS, searchFilter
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
    assert.deepEqual(impact.action, {type: "impact", subject: {type: "CustomObject", q: "Account"}}, "Impact Explorer on the page's object");
    const [named] = routeQuestion("What is the impact of changing Account.Region__c?", {host});
    assert.deepEqual(named.action, {type: "impact", subject: {type: "CustomField", q: "Account.Region__c"}});
    assert.equal(routeQuestion("Any high-impact permission changes?", {host}).some(route => route.key === "route:impact"), false,
      "high-impact is about permissions, not a change");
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

/**
 * Capabilities as the Universal Finder uses them, answering in Salesforce's own shapes: SOSL's
 * searchRecords with attributes.type, Tooling rows already given their API names by the
 * capability layer. `records`: what record SOSL finds; `direct`: what a name read finds, by object.
 */
function fakeCapabilities({fail = {}, records = null, direct = {}, deleted = null, viewAll = false} = {}) {
  const calls = [];
  const seen = {};
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  return {
    calls,
    seen,
    apiVersion: "66.0",
    describeGlobal: async () => guard("global", {sobjects: [
      {name: "Account", label: "Account", keyPrefix: "001", searchable: true, queryable: true},
      {name: "AccountContactRole", label: "Account Contact Role", keyPrefix: "02Z", searchable: false, queryable: true},
      {name: "Contact", label: "Contact", keyPrefix: "003", searchable: true, queryable: true},
      {name: "User", label: "User", keyPrefix: "005", searchable: true, queryable: true},
      {name: "Project__c", label: "Project", keyPrefix: "a01", searchable: true, queryable: true, custom: true}]}),
    describeObject: async name => guard(`describe:${name}`, {name,
      label: name,
      fields: [
        {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", updateable: true},
        {name: "Id", label: "Account ID", type: "id", updateable: false, permissionable: false},
        {name: "Region__c", label: "Region", type: "picklist", updateable: false, permissionable: true}]}),
    searchScopeOrder: async () => guard("scope", ["Project__c", "Account"]),
    rest: async url => {
      seen.sosl = decodeURIComponent(url);
      return guard("sosl", {searchRecords: records ?? [{attributes: {type: "Account"}, Id: "001000000000002AAA", Name: "Acme"}]});
    },
    searchUsers: async term => guard("users", {records: [{Id: "005000000000002AAA",
      Name: "John Smith",
      Username: "john@x.test",
      IsActive: false,
      Profile: {Name: "Sales"}}],
    term}),
    searchCustomFields: async term => guard("custom-fields", {records: SALESFORCE_ID.test(term) && !term.startsWith("00N000000000001") ? []
    : [{Id: "00N000000000001AAA",
      DeveloperName: "Acme_Score",
      NamespacePrefix: null,
      TableEnumOrId: "Account",
      QualifiedApiName: "Acme_Score__c",
      EntityDefinition: {QualifiedApiName: "Account"}}]}),
    searchCode: async (term, options) => {
      seen.code = options;
      return guard("code", {records: [{attributes: {type: "ApexClass"}, Id: "01p000000000002AAA", Name: "Billing", NamespacePrefix: null},
        {attributes: {type: "ApexClass"}, Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null}],
      failures: []});
    },
    searchMetadataComponents: async (type, term) => {
      seen.types = [...(seen.types || []), type];
      return guard(`meta:${type}`, {records: {
        Flow: [{DurableId: "300000000000001AAA", ApiName: "My_Flow", Label: "My Flow", ActiveVersionId: "301000000000001AAA", IsActive: true}],
        ApexClass: [{Id: "01p000000000001AAA", Name: "AccountService"}],
        ApexTrigger: [],
        PermissionSet: [{Id: "0PS000000000001AAA", Name: "Sales_Ops", Label: "Sales Ops", IsOwnedByProfile: false},
          {Id: "0PS000000000002AAA", Name: "X00e", Label: "Profile set", IsOwnedByProfile: true}],
        Profile: [],
        ValidationRule: [],
        LightningWebComponent: [],
        ApexPage: [{Id: "066000000000001AAA", Name: "InvoicePage", NamespacePrefix: null}]
      }[type] || [],
      term});
    },
    findDeletedRecord: async (objectApiName, id) => guard("deleted", deleted && id.startsWith("001000000000008") ? deleted : null),
    customObjectById: async () => guard("object-by-id", "Project__c"),
    query: async soql => {
      if (/FROM PermissionSetGroup\b/.test(soql)) return guard("psg", {records: [{Id: "0PG000000000001AAA", DeveloperName: "Sales_Bundle", MasterLabel: "Sales Bundle", Status: "Updated"}], soql});
      if (/FROM CustomPermission\b/.test(soql)) {
        return guard("custom-permissions", {records: [{Id: "0CP000000000001AAA", DeveloperName: "Approve_Refunds", MasterLabel: "Approve refunds"}]});
      }
      if (/FROM PermissionSetAssignment\b/.test(soql)) {
        seen.viewAll = soql;
        return guard("view-all", {records: viewAll ? [{Id: "0Pa000000000001AAA"}] : []});
      }
      if (/WHERE Id = '001000000000009/.test(soql)) return guard("record", {records: [{attributes: {type: "Account"}, Id: "001000000000009AAA", Name: "Globex"}]});
      if (/WHERE Id = /.test(soql)) return guard("record", {records: []});
      const object = /FROM (\w+) WHERE .* LIKE '%/.exec(soql)?.[1];
      if (object) {
        seen.direct = [...(seen.direct || []), soql];
        return guard(`direct:${object}`, {records: direct[object] || []});
      }
      return guard("query", {records: []});
    }
  };
}

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const me = {whoAmI: async () => ({id: "005000000000001AAA"})};
const by = (results, group) => results.find(result => result.group === group);

describe("Search: what is searched, and how deep", () => {
  test("a short term only searches objects; a longer one searches every group", () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    assert.deepEqual(service.plan("ac").map(([group]) => group), [RESULT_GROUPS.OBJECTS]);
    assert.deepEqual(service.plan("acme").map(([group]) => group), [RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS, RESULT_GROUPS.RECORDS,
      RESULT_GROUPS.USERS, RESULT_GROUPS.FLOWS, RESULT_GROUPS.CODE, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA]);
    assert.deepEqual(service.plan("Who can edit Account?").map(([group]) => group), [RESULT_GROUPS.OBJECTS], "questions are routed, not searched");
  });

  test("a filter searches only its own groups; the rest are reported as not searched, with the reason", () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const groups = filter => service.plan("acme", null, {filter}).map(([group]) => group);
    assert.deepEqual(groups("code"), [RESULT_GROUPS.CODE]);
    assert.deepEqual(groups("schema"), [RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS]);
    assert.deepEqual(groups("setup"), [RESULT_GROUPS.METADATA]);
    assert.deepEqual(SEARCH_FILTERS.map(filter => filter.label), ["All", "Records", "Users", "Objects & fields", "Flows", "Code", "Access", "Setup"]);
    assert.equal(searchFilter("nonsense").id, "all");
    const short = service.skipped("ac");
    assert.equal(short.length, 7);
    assert.ok(short.every(item => item.reason === "Type at least 3 characters"));
    assert.deepEqual(service.skipped("acme"), []);
    assert.equal(service.skipped("Account.Na")[0].reason, "Object.Field searches that object's fields only");
    assert.deepEqual(service.skipped("001000000000001AAA"), [], "an Id is looked up, not searched");
  });

  test("every group says what it searched: which objects, which fields, and whether there is more", async () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const results = await service.search("acme");
    const records = by(results, RESULT_GROUPS.RECORDS).coverage;
    assert.equal(records.summary, "in 3 objects");
    assert.equal(records.scope, "Project, Account and Contact: every searchable field, only the records you can see.");
    assert.ok(records.notes.includes("Not searchable for you: Opportunity, Lead and Case (no access, or search is off for the object)."));
    assert.match(by(results, RESULT_GROUPS.USERS).coverage.scope, /name, username, email, alias/);
    assert.match(by(results, RESULT_GROUPS.CODE).coverage.scope, /Apex classes and triggers by name and inside their code/);
    assert.match(by(results, RESULT_GROUPS.FIELDS).coverage.scope, /^Custom fields on every object, by API name\. Standard fields: choose Objects & fields/);
    assert.equal(by(results, RESULT_GROUPS.OBJECTS).coverage.summary, "all 5 objects");
    assert.ok(results.every(result => result.coverage), "no group without its coverage");
  });

  test("groups arrive one by one with links into the existing features, and each result copies its Id or API name", async () => {
    const capabilities = fakeCapabilities();
    const service = new CommandSearchService({capabilities, host});
    const arrived = [];
    const results = await service.search("acme", {onGroup: group => arrived.push(group)});
    assert.equal(arrived.length, 8);
    const items = group => by(results, group).items;
    assert.equal(items(RESULT_GROUPS.RECORDS)[0].href, `https://${host}/001000000000002AAA`);
    assert.deepEqual(items(RESULT_GROUPS.RECORDS)[0].copy, [{label: "Copy Id", value: "001000000000002AAA"}]);
    assert.equal(items(RESULT_GROUPS.USERS)[0].detail, "john@x.test · Sales · inactive");
    assert.deepEqual(items(RESULT_GROUPS.USERS)[0].copy.map(copy => copy.value), ["005000000000002AAA", "john@x.test"]);
    assert.deepEqual(params(items(RESULT_GROUPS.USERS)[0].href), {host, user: "005000000000002AAA"});
    assert.deepEqual(items(RESULT_GROUPS.USERS)[0].alt[0].action, {type: "tool", kind: "users", userId: "005000000000002AAA"}, "user tools");
    assert.deepEqual(items(RESULT_GROUPS.RECORDS)[0].alt[0].action, {type: "record360", recordId: "001000000000002AAA", objectApiName: "Account"},
      "Record 360 first");
    assert.deepEqual(items(RESULT_GROUPS.RECORDS)[0].alt[1].action.type, "preview", "record preview");
    assert.deepEqual(items(RESULT_GROUPS.RECORDS)[0].alt[2].action,
      {type: "tool", kind: "sobject", recordId: "001000000000002AAA", objectApiName: "Account"}, "record tools");
    assert.deepEqual(params(items(RESULT_GROUPS.FLOWS)[0].href), {host, flowId: "301000000000001AAA", flowDefId: "300000000000001AAA"});
    assert.deepEqual(items(RESULT_GROUPS.FLOWS)[0].copy, [{label: "Copy API name", value: "My_Flow"}]);
    assert.deepEqual(items(RESULT_GROUPS.FLOWS)[0].alt.map(alt => alt.label), ["Impact", "Who can run"]);
    // A flow Salesforce provides: its DurableId is its namespaced name, so who can run it cannot be read.
    const provided = service.flowItem({DurableId: "standard_approvals__EvaluateApproval",
      ApiName: "EvaluateApproval",
      NamespacePrefix: "standard_approvals",
      Label: "Approvals Workflow: Evaluate Approval Requests",
      ProcessType: "Flow",
      IsActive: true});
    assert.equal(provided.detail, "standard_approvals__EvaluateApproval · Screen flow");
    assert.deepEqual(provided.copy, [{label: "Copy API name", value: "standard_approvals__EvaluateApproval"}]);
    assert.deepEqual(provided.alt.map(alt => alt.label), ["Impact"]);
    assert.deepEqual(provided.alt[0].action.subject, {type: "Flow", q: "standard_approvals__EvaluateApproval"});
    assert.deepEqual(items(RESULT_GROUPS.PERMISSIONS).map(item => item.label), ["Sales Ops", "Sales Bundle"], "profile-owned sets are left out");
    assert.deepEqual(items(RESULT_GROUPS.PERMISSIONS)[0].copy[0], {label: "Copy API name", value: "Sales_Ops"});
    assert.deepEqual((await service.objects("acc")).items[0].copy, [{label: "Copy API name", value: "Account"}]);
    assert.match(items(RESULT_GROUPS.METADATA).at(-1).label, /Search "acme" in Metadata 360/);
    assert.equal(items(RESULT_GROUPS.METADATA).at(-1).fallback, true, "always offered, so never a match");
  });
});

describe("Search: records, fields and code", () => {
  test("records: the page's object, then the user's own search scope, then the main objects, in every searchable field; SOSL escaped", async () => {
    const capabilities = fakeCapabilities({records: []});
    await new CommandSearchService({capabilities, host}).records("Acme & Co", {kind: PAGE_KINDS.RECORD, objectApiName: "Project__c"});
    assert.match(capabilities.seen.sosl,
      /FIND \{Acme \\& Co\*\} IN ALL FIELDS RETURNING Project__c\(Id, Name LIMIT 3\), Account\(Id, Name LIMIT 3\), Contact\(Id, Name LIMIT 3\) LIMIT 7$/);
    assert.equal(capabilities.seen.sosl.includes("Opportunity"), false, "not searchable in this org");
    assert.equal(capabilities.seen.sosl.includes("User("), false, "users have their own group");
    assert.equal(soslTerm("a"), null);
    assert.equal(soslTerm("{x}"), "\\{x\\}*");
  });

  test("a record found by another field says so; Records searches deeper and says when there is more", async () => {
    const many = Array.from({length: 41}, (_, index) => ({attributes: {type: "Contact"}, Id: `003${String(index).padStart(15, "0")}`, Name: `Rita ${index}`}));
    const capabilities = fakeCapabilities({records: [{attributes: {type: "Contact"}, Id: "003000000000001AAA", Name: "Rita Buyer"}]});
    const [found] = (await new CommandSearchService({capabilities, host}).records("acme", null)).items;
    assert.equal(found.detail, "Contact · matched in another field", "the email, phone or another text field matched");
    const deep = new CommandSearchService({capabilities: fakeCapabilities({records: many}), host});
    const [[, loader]] = deep.plan("rita", null, {filter: "records"});
    const answer = await loader();
    assert.equal(answer.items.length, 40);
    assert.equal(answer.coverage.more, true);
  });

  test("fields: custom fields on every object by API name, and every field of the page's object", async () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const anywhere = await service.fields("acme", null);
    assert.deepEqual(anywhere.items.map(item => item.label), ["Account.Acme_Score__c"]);
    assert.deepEqual(anywhere.items[0].copy, [{label: "Copy API name", value: "Acme_Score__c"}, {label: "Copy Id", value: "00N000000000001AAA"}]);
    assert.deepEqual(anywhere.items[0].alt[0], {label: "Impact", action: {type: "impact", subject: {type: "CustomField", q: "Account.Acme_Score__c"}}});
    assert.deepEqual(params(anywhere.items[0].alt[1].href), {host, mode: "field", subject: "Account.Acme_Score__c"});
    const onPage = await service.fields("region", record);
    assert.equal(onPage.items[0].label, "Account.Region__c", "the page's object first, with its label and type");
    assert.match(onPage.items[0].detail, /Region · picklist · read-only for you/);
    assert.equal(onPage.coverage.summary, "custom fields + Account");
  });

  test("Object.Field and the page's object find fields; a custom field search that fails leaves the others", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No Tooling access");
    const service = new CommandSearchService({capabilities: fakeCapabilities({fail: {"custom-fields": denied}}), host});
    const [[, fields]] = service.plan("Account.ann");
    assert.deepEqual((await fields()).items.map(item => item.label), ["Account.AnnualRevenue"]);
    const onPage = await service.plan("fields", record)[0][1]();
    assert.equal(onPage.items.length, 3);
    assert.match(onPage.items.find(item => item.label === "Account.Region__c").detail, /read-only for you/, "field-level security");
    assert.doesNotMatch(onPage.items.find(item => item.label === "Account.Id").detail, /read-only for you/, "system fields are never editable");
    const partly = await service.fields("region", record);
    assert.equal(partly.items[0].label, "Account.Region__c");
    assert.deepEqual(partly.coverage.notes, ["Custom fields on other objects: unavailable (No Tooling access)."]);
    await assert.rejects(service.fields("region", null), /No Tooling access/, "nothing else to search: the group says why");
  });

  test("code: names first, then code that mentions the term; Visualforce and Aura under Code; names alone when the code search fails", async () => {
    const capabilities = fakeCapabilities();
    const service = new CommandSearchService({capabilities, host});
    const all = await service.code("acme", null);
    assert.deepEqual(all.items.map(item => item.label), ["AccountService", "Billing"]);
    assert.equal(all.items[0].detail, "Apex class");
    assert.equal(all.items[1].detail, "Apex class · “acme” in its code");
    assert.deepEqual(params(all.items[1].href), {host, type: "ApexClass", q: "01p000000000002AAA"});
    assert.deepEqual(all.items[1].copy, [{label: "Copy name", value: "Billing"}, {label: "Copy Id", value: "01p000000000002AAA"}]);
    // Who can run it, path by path, in Permission Analysis.
    assert.deepEqual(params(all.items[1].alt.find(alt => alt.label === "Who has access").href), {host, mode: "apexClass", subject: "01p000000000002AAA"});
    assert.deepEqual(capabilities.seen.code.kinds, ["apex"]);
    assert.equal(capabilities.seen.types.includes("ApexPage"), false, "Visualforce: under Code");

    const deep = await service.plan("invoice", null, {filter: "code"})[0][1]();
    assert.deepEqual(capabilities.seen.code.kinds, ["apex", "visualforce"]);
    const page = deep.items.find(item => item.label === "InvoicePage");
    assert.equal(page.detail, "Visualforce page");
    assert.equal(page.href, `https://${host}/lightning/setup/ApexPages/page?address=%2F066000000000001AAA`);

    const unsearchable = new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "entity type ApexClass does not support search");
    const namesOnly = await new CommandSearchService({capabilities: fakeCapabilities({fail: {code: unsearchable}}), host}).code("acme", null);
    assert.deepEqual(namesOnly.items.map(item => item.label), ["AccountService"]);
    assert.ok(namesOnly.coverage.notes.includes("Searching inside code is unavailable (entity type ApexClass does not support search): names only."));
  });

  test("Access searches custom permissions too, under its own filter", async () => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(), host});
    const deep = await service.plan("refund", null, {filter: "access"})[0][1]();
    const permission = deep.items.find(item => item.label === "Approve refunds");
    assert.equal(permission.detail, "Custom permission · Approve_Refunds");
    assert.match(deep.coverage.scope, /and custom permissions/);
  });
});

describe("Search: an Id", () => {
  const lookup = async (id, options) => {
    const service = new CommandSearchService({capabilities: fakeCapabilities(options), host});
    const [[group, loader]] = service.plan(id, null, {filter: "code"});
    assert.equal(group, RESULT_GROUPS.RECORDS, "an Id is looked up whatever the filter");
    return loader();
  };

  test("a record Id finds the record by name", async () => {
    const {items} = await lookup("001000000000009AAA");
    assert.equal(items[0].label, "Globex");
    assert.equal(items[0].detail, "Account");
  });

  test("a deleted record is found in the Recycle Bin", async () => {
    const {items} = await lookup("001000000000008AAA", {deleted: {attributes: {type: "Account"}, Id: "001000000000008AAA", Name: "Old Co"}});
    assert.equal(items[0].detail, "Account · in the Recycle Bin");
    assert.equal(items[0].href, `https://${host}/lightning/o/DeleteEvent/home`);
  });

  test("a record that is not there for you is reported, not invented", async () => {
    const answer = await lookup("001000000000007AAA");
    assert.deepEqual(answer.items, []);
    assert.deepEqual(answer.coverage.lookup, {object: "Account", objectApiName: "Account", notFound: true});
    const unknown = await lookup("a0Z000000000001AAA");
    assert.deepEqual(unknown.coverage.lookup, {prefix: "a0Z", unknown: true});
  });

  test("a component Id opens the component, even as the 15-character Id", async () => {
    const apex = await lookup("01p000000000001");
    assert.equal(apex.items[0].group, RESULT_GROUPS.CODE);
    assert.equal(apex.items[0].label, "AccountService");
    const field = await lookup("00N000000000001AAA");
    assert.equal(field.items[0].label, "Account.Acme_Score__c");
    const object = await lookup("01I000000000001AAA");
    assert.equal(object.items[0].label, "Project");
    const missing = await lookup("01q000000000009AAA");
    assert.deepEqual(missing.coverage.lookup, {component: "Apex trigger", notFound: true});
  });
});

describe("Search: when nothing is found, why", () => {
  const nothing = async (term, options = {}, filter = "all") => {
    const capabilities = fakeCapabilities({records: [], ...options});
    const service = new CommandSearchService({capabilities, host, pageService: me});
    const results = await service.search(term, {filter});
    const streamed = [];
    const checks = await service.diagnose(term, {filter, results, onCheck: check => streamed.push(check.id)});
    assert.deepEqual(streamed, checks.map(check => check.id), "each check streams as it is made");
    return {checks, capabilities, check: id => checks.find(item => item.id === id)};
  };

  test("it says what was searched, reads the names directly (not through the search index), and whether sharing hides records", async () => {
    const {checks, check, capabilities} = await nothing("XYZ999");
    assert.deepEqual(checks.map(item => item.id), ["searched", "objects", "direct", "sharing", "words"]);
    assert.equal(check("searched").title, "Searched records in 3 objects");
    assert.equal(check("direct").title, "No record you can see has it in its name");
    assert.equal(check("direct").text, "Read directly in Project, Account and Contact, without the search index.");
    assert.match(capabilities.seen.direct.find(soql => /FROM Account/.test(soql)), /^SELECT Id, Name FROM Account WHERE Name LIKE '%XYZ999%' LIMIT 3$/);
    assert.equal(check("sharing").title, "Only records shared with you");
    assert.deepEqual(params(check("sharing").action.href), {host, user: "me", tab: "records"});
    assert.match(capabilities.seen.viewAll, /AssigneeId = '005000000000001AAA' AND PermissionSet\.PermissionsViewAllData = true/);
    assert.ok(checks.every(item => !/does not exist|doesn't exist/i.test(`${item.title} ${item.text}`)), "never 'does not exist'");
  });

  test("with View All Data, sharing hides nothing", async () => {
    const {check} = await nothing("XYZ999", {viewAll: true});
    assert.equal(check("sharing").status, "ok");
    assert.equal(check("sharing").title, "Sharing hides nothing from you");
  });

  test("a record search missed is found by its name: not in search yet, or inside a word", async () => {
    const fresh = await nothing("Globex", {direct: {Account: [{attributes: {type: "Account"}, Id: "001000000000005AAA", Name: "Globex Labs"}]}});
    assert.equal(fresh.check("direct").status, "found");
    assert.equal(fresh.check("direct").title, "Found 1 record by reading the names directly");
    assert.match(fresh.check("direct").text, /adds new and changed records to search after a few minutes/);
    assert.equal(fresh.check("direct").items[0].detail, "Account · not in search yet");
    const middle = await nothing("lobex", {direct: {Account: [{attributes: {type: "Account"}, Id: "001000000000005AAA", Name: "Globex"}]}});
    assert.match(middle.check("direct").text, /matches the start of words, and these have “lobex” inside a word/);
    assert.equal(middle.check("direct").items[0].detail, "Account · inside a word");
  });

  test("under a filter, it offers to search everything; a failed group is said first", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to Apex");
    const {checks} = await nothing("XYZ999", {fail: {code: denied,
      "meta:ApexClass": denied,
      "meta:ApexTrigger": denied,
      "meta:LightningWebComponent": denied,
      "meta:AuraComponent": denied,
      "meta:ApexPage": denied,
      "meta:ApexComponent": denied}}, "code");
    assert.equal(checks[0].id, "filter");
    assert.deepEqual(checks[0].action, {type: "filter", filter: "all", label: "Search everything"});
    assert.equal(checks[1].id, "failed:Code");
    assert.equal(checks[1].text, "No access to Apex");
  });

  test("a short term, a question and Object.Field each say why they were not searched", async () => {
    assert.equal((await nothing("ab")).checks[0].id, "short");
    assert.equal((await nothing("What is XYZ999?")).checks[0].id, "question");
    assert.equal((await nothing("Account.XYZ999")).checks[0].title, "Only Account's fields searched");
  });

  test("an Id that is not there: no object uses it, or none you can see", async () => {
    const unknown = await nothing("a0Z000000000001AAA");
    assert.equal(unknown.checks[0].id, "prefix");
    const missing = await nothing("001000000000007AAA");
    assert.deepEqual(missing.checks.map(check => check.id), ["record", "sharing"]);
    assert.equal(missing.check("record").title, "No Account with this Id that you can see");
  });
});
