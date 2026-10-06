/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON. */
import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {checkCall, identityFrom, orgOrigin, runBrowserCalls, MAX_CALLS_PER_BATCH} from "../../addon/shared/browser-relay.js";
import {AgentClient, AgentConnectionError, followBrowserCalls} from "../../addon/shared/agent-client.js";

const HOST = "acme.my.salesforce.com";
const BASE = "/services/data/v66.0";
let next = 0;
const id = () => (++next).toString(16).padStart(32, "0");
const call = (method, path, extra = {}) => ({id: id(), operation: "direct.test", method, path, body: null, write: method !== "GET", ...extra});

describe("Agent requests made in this browser (extension mode)", () => {
  test("only the reviewed REST endpoints run, with plain names and Ids", () => {
    for (const path of [`${BASE}/`, `${BASE}/sobjects`, `${BASE}/sobjects/Account/describe`, `${BASE}/sobjects/Project__c`,
      `${BASE}/sobjects/Account/001000000000001AAA/Contacts`, `${BASE}/query?q=SELECT%20Id%20FROM%20Account%20LIMIT%205`,
      `${BASE}/search?q=FIND%20%7BAcme%7D`]) {
      assert.equal(checkCall(call("GET", path)).ok, true, path);
    }
    for (const path of ["/services/oauth2/userinfo", `${BASE}/tooling/query?q=x`, `${BASE}/sobjects/Account/../User`,
      `${BASE}/query?q=x&y=1`, `${BASE}/query?q=a b`, "https://evil.example.com/services/data/v66.0/sobjects",
      `${BASE}/sobjects/Account/001000000000001AAA`, `${BASE}/composite`, `${BASE}/sobjects/Account/describe/layouts`]) {
      assert.deepEqual(checkCall(call("GET", path)), {ok: false, reason: "not allowed"}, path);
    }
    assert.equal(checkCall(call("PUT", `${BASE}/sobjects/Account`)).ok, false);
    assert.equal(checkCall({...call("GET", `${BASE}/sobjects`), id: "not-an-id"}).reason, "malformed");
  });

  test("changes run only when the user confirmed, and must be labelled as changes", () => {
    const create = call("POST", `${BASE}/sobjects/Account`, {body: {Name: "Acme"}});
    assert.deepEqual(checkCall(create), {ok: false, reason: "not confirmed"});
    assert.deepEqual(checkCall(create, {allowWrites: true}), {ok: true, write: true});
    assert.equal(checkCall(call("PATCH", `${BASE}/sobjects/Account/001000000000001AAA`, {body: {Name: "B"}}), {allowWrites: true}).ok, true);
    assert.equal(checkCall(call("DELETE", `${BASE}/sobjects/Account/001000000000001AAA`), {allowWrites: true}).ok, true);
    // A change the backend calls a read is refused, confirmed or not.
    assert.equal(checkCall({...create, write: false}, {allowWrites: true}).reason, "mislabelled");
    assert.equal(checkCall(call("POST", `${BASE}/sobjects/Account`, {body: {}}), {allowWrites: true}).reason, "bad body");
    assert.equal(checkCall(call("GET", `${BASE}/sobjects`, {body: {x: 1}})).reason, "unexpected body");
  });

  test("a batch runs in order on this org only; refusals and failures answer with status 0", async () => {
    const made = [];
    const execute = async request => {
      made.push(request);
      if (request.path.endsWith("/describe")) throw new Error("offline");
      return {status: 200, body: {records: []}};
    };
    const read = call("GET", `${BASE}/query?q=SELECT%20Id%20FROM%20Account`);
    const describe = call("GET", `${BASE}/sobjects/Account/describe`);
    const change = call("POST", `${BASE}/sobjects/Account`, {body: {Name: "Acme"}});
    const batch = {run_id: "r1", instance_url: `https://${HOST}`, calls: [read, describe, change]};

    const results = await runBrowserCalls(batch, {execute, hostname: HOST});
    assert.deepEqual(results, [
      {id: read.id, status: 200, body: {records: []}},
      {id: describe.id, status: 0, body: null},
      {id: change.id, status: 0, body: null}
    ]);
    assert.deepEqual(made.map(request => request.method), ["GET", "GET"], "the unconfirmed change never ran");
    assert.equal(made[0].body, undefined);

    made.length = 0;
    const otherOrg = await runBrowserCalls({...batch, instance_url: "https://other.my.salesforce.com"}, {execute, hostname: HOST});
    assert.equal(made.length, 0, "a batch for another org runs nothing");
    assert.ok(otherOrg.every(result => result.status === 0));

    const many = {...batch, calls: Array.from({length: MAX_CALLS_PER_BATCH + 5}, () => call("GET", `${BASE}/sobjects`))};
    assert.equal((await runBrowserCalls(many, {execute: async () => ({status: 200, body: {}}), hostname: HOST})).length, MAX_CALLS_PER_BATCH);
  });

  test("the session is opened with names and Ids only, from Salesforce's userinfo", () => {
    const info = {organization_id: "00D000000000001AAA",
      user_id: "005000000000001AAA",
      preferred_username: "ada@example.com",
      name: "Ada",
      email: "ada@example.com",
      urls: {rest: "x"}};
    assert.deepEqual(identityFrom(info, HOST), {org_id: "00D000000000001AAA",
      user_id: "005000000000001AAA",
      username: "ada@example.com",
      display_name: "Ada",
      instance_url: `https://${HOST}`});
    assert.equal(identityFrom({...info, organization_id: "x"}, HOST), null);
    assert.equal(identityFrom(info, "evil.example.com"), null);
    assert.equal(orgOrigin("ACME.my.salesforce.com"), `https://${HOST}`);
    assert.equal(orgOrigin("acme.my.salesforce.com.evil.test"), null);
  });

  test("the client follows a run to its answer, sending only Salesforce's answers back", async () => {
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push({url, init});
      const body = JSON.parse(init.body);
      const done = {status: "complete", answer: `rows: ${body.results[0].body.totalSize}`};
      return {ok: true, status: 200, json: async () => done};
    };
    const client = new AgentClient({fetchImpl, token: "backend-session"});
    const first = {status: "salesforce_calls",
      run_id: "run-1",
      instance_url: `https://${HOST}`,
      calls: [call("GET", `${BASE}/query?q=SELECT%20Id%20FROM%20Account`)]};
    const answer = await followBrowserCalls(client, first, {run: batch => batch.calls.map(item => ({id: item.id, status: 200, body: {totalSize: 3}}))});
    assert.equal(answer.answer, "rows: 3");
    assert.equal(sent[0].url, "http://localhost:8000/api/v1/agent/runs/run-1/results");
    assert.equal(sent[0].init.credentials, "omit");
    assert.equal(sent[0].init.headers.Authorization, "Bearer backend-session");
    // An answer without requests is returned as it is.
    assert.deepEqual(await followBrowserCalls(client, {status: "complete", answer: "hi"}, {run: () => []}), {status: "complete", answer: "hi"});
    // A run that never ends is cut off.
    const looping = {request: async () => first, sendResults: async () => first};
    await assert.rejects(followBrowserCalls(looping, first, {run: () => [], maxSteps: 3}), AgentConnectionError);
  });

  test("extension sessions: opened anonymously with the identity, closed with the backend session", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({url, init});
      return {ok: true, status: 200, json: async () => ({})};
    };
    const client = new AgentClient({fetchImpl, token: "old"});
    await client.openExtensionSession({org_id: "00D000000000001", user_id: "005000000000001", username: "a@b", instance_url: `https://${HOST}`});
    await client.closeExtensionSession();
    assert.equal(calls[0].url, "http://localhost:8000/api/v1/auth/extension/session");
    assert.equal(calls[0].init.headers.Authorization, undefined);
    assert.equal(JSON.parse(calls[0].init.body).instance_url, `https://${HOST}`);
    assert.equal(calls[1].url, "http://localhost:8000/api/v1/auth/extension/logout");
    assert.equal(calls[1].init.headers.Authorization, "Bearer old");
  });
});
