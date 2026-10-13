/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON. */
import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {AgentClient, AgentConnectionError, backendBaseUrl, markdownBlocks, waitForSignIn} from "../../addon/shared/index.js";

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, init});
    const next = typeof responses === "function" ? responses(url, init) : responses.shift();
    if (next instanceof Error) throw next;
    return {ok: next.status < 400,
      status: next.status,
      json: async () => {
        if (next.body === undefined) throw new Error("no body");
        return next.body;
      }};
  };
  return {calls, fetchImpl};
}

describe("Agent client (popup chat)", () => {
  test("never sends cookies; only the backend session token, and only once signed in", async () => {
    const {calls, fetchImpl} = fakeFetch([{status: 200, body: {auth_mode: "salesforce"}}, {status: 200, body: {answer: "ok"}}]);
    await new AgentClient({fetchImpl}).authMode();
    await new AgentClient({fetchImpl, token: "backend-session"}).chat("What changed today?", "c-1");
    assert.equal(calls[0].url, "http://localhost:8000/api/v1/auth/salesforce/mode");
    assert.equal(calls[0].init.credentials, "omit");
    assert.equal(calls[0].init.headers.Authorization, undefined);
    assert.equal(calls[1].init.credentials, "omit");
    assert.equal(calls[1].init.headers.Authorization, "Bearer backend-session");
    assert.deepEqual(JSON.parse(calls[1].init.body), {message: "What changed today?", conversation_id: "c-1"});
  });

  test("sign-in endpoints are anonymous even when a token exists", async () => {
    const {calls, fetchImpl} = fakeFetch([{status: 200, body: {}}, {status: 200, body: {}}]);
    const client = new AgentClient({fetchImpl, token: "old"});
    await client.startSignIn("jyoti");
    await client.collectSignIn("state-1", "nonce-1");
    assert.equal(calls.every(call => call.init.headers.Authorization === undefined), true);
    assert.deepEqual(JSON.parse(calls[0].init.body), {org: "jyoti"});
    assert.deepEqual(JSON.parse(calls[1].init.body), {state: "state-1", login_nonce: "nonce-1"});
  });

  test("sign-in names the org's My Domain, so Salesforce can recognize the browser's login", async () => {
    const {calls, fetchImpl} = fakeFetch([{status: 200, body: {}}, {status: 200, body: {}}]);
    const client = new AgentClient({fetchImpl});
    await client.startSignIn(null, "acme.my.salesforce.com");
    await client.startSignIn();
    assert.deepEqual(JSON.parse(calls[0].init.body), {login_host: "acme.my.salesforce.com"});
    assert.equal(calls[1].init.body, undefined, "nothing to send without an org or a host");
  });

  test("errors say what happened: unreachable, signed out, or refused with the backend's message", async () => {
    await assert.rejects(new AgentClient({fetchImpl: fakeFetch([new TypeError("Failed to fetch")]).fetchImpl}).authMode(),
      error => error instanceof AgentConnectionError && error.kind === "unreachable");
    await assert.rejects(new AgentClient({fetchImpl: fakeFetch([{status: 401, body: {error: {code: "UNAUTHENTICATED", message: "Sign in again"}}}]).fetchImpl})
      .chat("hi"), error => error.kind === "signed_out" && error.message === "Sign in again");
    await assert.rejects(new AgentClient({fetchImpl: fakeFetch([{status: 409}]).fetchImpl}).confirm("a-1"),
      error => error.kind === "rejected" && /409/.test(error.message));
  });

  test("the backend URL is http(s) only, origin only", () => {
    assert.equal(backendBaseUrl("https://agent.example.test/api/"), "https://agent.example.test");
    assert.equal(backendBaseUrl("file:///etc/passwd"), "http://localhost:8000");
    assert.equal(backendBaseUrl(""), "http://localhost:8000");
    assert.equal(new AgentClient({baseUrl: "javascript:alert(1)"}).baseUrl, "http://localhost:8000");
  });

  test("sign-in polls until signed in, and gives up at the deadline", async () => {
    let polls = 0;
    const client = {collectSignIn: async () => (++polls < 3 ? {status: "pending"} : {status: "signed_in", session_token: "t", username: "ada@x"})};
    const result = await waitForSignIn(client, {state: "s", loginNonce: "n"}, {sleep: async () => {}});
    assert.equal(result.session_token, "t");
    assert.equal(polls, 3);
    let clock = 0;
    await assert.rejects(waitForSignIn({collectSignIn: async () => ({status: "pending"})}, {state: "s", loginNonce: "n"},
      {sleep: async () => { clock += 1000; }, now: () => clock, timeoutMs: 3000}), /did not finish in time/);
  });

  test("answers are split into text parts (lists and bold), never HTML", () => {
    const blocks = markdownBlocks("**Setup changes**\n- 10:42 · Flows: Changed flow <b>X</b>\n- 09:31 · `Manage Users`\n\nDone.");
    assert.deepEqual(blocks[0], {type: "paragraph", parts: [{strong: "Setup changes"}]});
    assert.equal(blocks[1].type, "list");
    assert.deepEqual(blocks[1].items[0], [{text: "10:42 · Flows: Changed flow <b>X</b>"}], "markup stays text");
    assert.deepEqual(blocks[1].items[1], [{text: "09:31 · "}, {code: "Manage Users"}]);
    assert.deepEqual(blocks[2], {type: "paragraph", parts: [{text: "Done."}]});
    // A query the Agent wrote stays one code part, markup and all, never HTML.
    assert.deepEqual(markdownBlocks("`SELECT Id FROM Account WHERE Name = '<b>'`")[0].parts,
      [{code: "SELECT Id FROM Account WHERE Name = '<b>'"}]);
  });
});
