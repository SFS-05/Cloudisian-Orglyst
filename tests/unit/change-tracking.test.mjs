import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  ChangeTracker, collectSnapshot, diffSnapshots, pickBaseline, InMemoryIDBStore, SNAPSHOT_DB, SNAPSHOTS_PER_ORG,
  MonitorService, needsAttention, ERROR_CATEGORIES, SalesforceError, routeQuestion, MONITOR_FOCUS
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const DAY = 86_400_000;
const START = Date.parse("2026-09-01T10:00:00Z");

/** An org whose state the test changes between snapshots. */
function org(state) {
  const calls = [];
  return {
    calls,
    apiVersion: "66.0",
    query: async (soql, options = {}) => {
      calls.push({soql, tooling: Boolean(options.tooling), allPages: Boolean(options.allPages)});
      if (state.fail?.some(pattern => pattern.test(soql))) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Not allowed");
      if (/FROM PermissionSetAssignment/.test(soql)) {
        return {records: state.admins.map(([id, name]) => ({AssigneeId: id, Assignee: {Name: name}, PermissionSet: {PermissionsModifyAllData: true}}))};
      }
      if (/FROM PermissionSet /.test(soql)) return {records: state.sets};
      if (/FROM FlowDefinitionView/.test(soql)) return {records: state.flows};
      if (/FROM CustomField/.test(soql)) return {records: state.fields};
      if (/FROM CustomObject/.test(soql)) return {records: [{Id: "01I000000000001AAA", DeveloperName: "Project"}]};
      if (/FROM ApexClass/.test(soql)) return {records: state.classes};
      throw new Error(`unexpected ${soql}`);
    }
  };
}

function baseState() {
  return {
    admins: [["005A", "Ada Admin"]],
    sets: [{Id: "0PS1", Name: "Ops", Label: "Ops", IsOwnedByProfile: false, PermissionsViewAllData: false}],
    flows: [{DurableId: "300A", ApiName: "Lead_Route", Label: "Lead Route", IsActive: true, ActiveVersionId: "301A1"},
      {DurableId: "300B", ApiName: "Old", Label: "Old", IsActive: true, ActiveVersionId: "301B1"}],
    fields: [{Id: "00N1", DeveloperName: "Region", TableEnumOrId: "Account"}],
    classes: [{Id: "01p1", Name: "AccountService", LengthWithoutComments: 100, LastModifiedDate: "2026-08-01T00:00:00.000+0000"}]
  };
}

describe("Change tracking: snapshots", () => {
  test("a snapshot records holders, permission sets, flows, fields and Apex; custom object names are resolved", async () => {
    const state = baseState();
    state.fields.push({Id: "00N2", DeveloperName: "Budget", TableEnumOrId: "01I000000000001AAA"});
    const snapshot = await collectSnapshot(org(state), {host, now: START});
    assert.equal(snapshot.key, `${host}|2026-09-01`);
    assert.deepEqual(snapshot.access["Modify All Data"], [{id: "005A", name: "Ada Admin"}]);
    assert.deepEqual(snapshot.fields.map(field => field.name), ["Account.Region__c", "Project__c.Budget__c"]);
    assert.equal(snapshot.flows[0].activeVersionId, "301A1");
    assert.deepEqual(snapshot.reasons, {});
  });

  test("before/after: who gained or lost access, set changes, new flow versions, fields and Apex", async () => {
    const state = baseState();
    const before = await collectSnapshot(org(state), {host, now: START});
    state.admins.push(["005B", "Bob Builder"]);
    state.sets[0].PermissionsViewAllData = true;
    state.flows[0].ActiveVersionId = "301A2";
    state.flows[1].IsActive = false;
    state.flows.push({DurableId: "300C", ApiName: "New_Flow", Label: "New Flow", IsActive: true, ActiveVersionId: "301C1"});
    state.fields = [];
    state.classes[0].LastModifiedDate = "2026-09-05T00:00:00.000+0000";
    state.classes.push({Id: "01p2", Name: "Helper", LastModifiedDate: "2026-09-05T00:00:00.000+0000"});
    const after = await collectSnapshot(org(state), {host, now: START + (7 * DAY)});
    const diff = diffSnapshots(before, after);
    assert.deepEqual(diff.access, [{permission: "Modify All Data", gained: [{id: "005B", name: "Bob Builder"}], lost: []}]);
    assert.deepEqual(diff.permissionSets.changed, [{id: "0PS1", name: "Ops", gained: ["View All Data"], lost: []}]);
    assert.deepEqual(diff.flows.newVersion.map(flow => flow.name), ["Lead Route"]);
    assert.deepEqual(diff.flows.deactivated.map(flow => flow.name), ["Old"]);
    assert.deepEqual(diff.flows.added.map(flow => flow.name), ["New Flow"]);
    assert.deepEqual(diff.fields.removed.map(field => field.name), ["Account.Region__c"]);
    assert.deepEqual(diff.apex.modified.map(cls => cls.name), ["AccountService"]);
    assert.deepEqual(diff.apex.added.map(cls => cls.name), ["Helper"]);
    assert.equal(diff.total, 8);
  });

  test("a category one snapshot could not read is 'not comparable', never 'no changes'", async () => {
    const state = baseState();
    const before = await collectSnapshot(org(state), {host, now: START});
    state.fail = [/FROM PermissionSetAssignment/];
    state.admins.push(["005B", "Bob Builder"]);
    const after = await collectSnapshot(org(state), {host, now: START + DAY});
    const diff = diffSnapshots(before, after);
    assert.equal(after.access, null);
    assert.equal(diff.comparable.access, false);
    assert.equal(diff.access, undefined);
    assert.equal(diff.reasons.access, "Not allowed");
  });

  test("the baseline is the latest snapshot a week old, else the oldest earlier one", () => {
    const snap = (days) => ({key: `k${days}`, retrievedAt: START + (days * DAY)});
    const current = snap(20);
    assert.equal(pickBaseline([snap(1), snap(10), snap(12), snap(19), current], current).key, "k12");
    assert.equal(pickBaseline([snap(18), snap(19), current], current).key, "k18");
    assert.equal(pickBaseline([current], current), null);
  });
});

describe("Change tracking: storage and Monitor", () => {
  test("one snapshot per day per org, the latest SNAPSHOTS_PER_ORG kept, other orgs untouched", async () => {
    const store = await new InMemoryIDBStore({stores: SNAPSHOT_DB.stores}).open();
    await store.put("snapshots", "other|2026-09-01", {key: "other|2026-09-01", host: "other", retrievedAt: START});
    let now = START;
    const tracker = new ChangeTracker({capabilities: org(baseState()), store, host, now: () => now});
    await tracker.record();
    now += 3600_000;
    await tracker.record();
    assert.equal((await tracker.history()).length, 1, "same day replaces");
    for (let index = 1; index <= SNAPSHOTS_PER_ORG + 3; index++) {
      now = START + (index * DAY);
      await tracker.record();
    }
    const history = await tracker.history();
    assert.equal(history.length, SNAPSHOTS_PER_ORG);
    assert.equal(history.at(-1).retrievedAt, now);
    assert.equal((await store.getAll("snapshots")).filter(item => item.host === "other").length, 1);
  });

  test("Monitor compares today with a week ago and flags new high-impact holders", async () => {
    const store = await new InMemoryIDBStore({stores: SNAPSHOT_DB.stores}).open();
    const state = baseState();
    let now = START;
    const tracker = new ChangeTracker({capabilities: org(state), store, host, now: () => now});
    const first = await new MonitorService({capabilities: org(state), host, tracker, now: () => now}).load("tracking");
    assert.equal(first.diff, null, "nothing to compare with yet");
    state.admins.push(["005B", "Bob Builder"]);
    now = START + (8 * DAY);
    const tracking = await new MonitorService({capabilities: org(state), host, tracker, now: () => now}).load("tracking");
    assert.equal(tracking.baselineKey, `${host}|2026-09-01`);
    assert.equal(tracking.diff.access[0].gained[0].name, "Bob Builder");
    const [item] = needsAttention({tracking}, {host});
    assert.equal(item.key, "tracking:gained");
    assert.match(item.title, /^1 user gained high-impact access since/);
    assert.equal(item.evidence, "Snapshot comparison (this browser)");
    const unavailable = await new MonitorService({capabilities: org(state), host}).load("tracking");
    assert.equal(unavailable.available, false);
    assert.equal(routeQuestion("Who gained admin since last week?", {host}).find(route => route.action)?.action.focus, MONITOR_FOCUS.TRACKING);
  });
});
