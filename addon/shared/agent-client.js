/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON (login_nonce, conversation_id...). */
/**
 * The popup's client for the Orglyst backend (the Agent).
 *
 * It speaks the same API as the Agent app: Sign in with Salesforce (the
 * backend's own OAuth, in a separate window), then chat with a backend
 * session token. That token is a backend session, never a Salesforce
 * credential, and this browser's Salesforce session is never sent: requests
 * omit cookies and carry only the backend token.
 *
 * Extension mode has no sign-in: the backend gets a session for the org this
 * browser is logged in to, and asks the extension to make each Salesforce
 * request itself (see browser-relay.js).
 */
export const DEFAULT_BACKEND_URL = "http://localhost:8000";
export const BACKEND_URL_KEY = "agentBackendUrl";

/** The backend origin: http(s) only, no path, default the local backend. */
export function backendBaseUrl(value) {
  try {
    const url = new URL(value || DEFAULT_BACKEND_URL);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : DEFAULT_BACKEND_URL;
  } catch {
    return DEFAULT_BACKEND_URL;
  }
}

export class AgentConnectionError extends Error {
  constructor(kind, message, {status = null, code = null} = {}) {
    super(message);
    this.name = "AgentConnectionError";
    this.kind = kind; // "unreachable" | "signed_out" | "rejected"
    this.status = status;
    this.code = code;
  }
}

export class AgentClient {
  constructor({baseUrl = DEFAULT_BACKEND_URL, token = null, fetchImpl = (...args) => fetch(...args)} = {}) {
    this.baseUrl = backendBaseUrl(baseUrl);
    this.token = token;
    this.fetch = fetchImpl;
  }

  async request(path, {method = "GET", body = undefined, anonymous = false} = {}) {
    let response;
    try {
      response = await this.fetch(this.baseUrl + path, {
        method,
        credentials: "omit",
        headers: {
          ...(anonymous || !this.token ? {} : {Authorization: `Bearer ${this.token}`}),
          ...(body === undefined ? {} : {"Content-Type": "application/json"})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch {
      // A refused CORS request looks exactly like a backend that is not running.
      throw new AgentConnectionError("unreachable", `The Agent backend at ${this.baseUrl} did not answer this extension.`);
    }
    if (!response.ok) {
      let detail = null;
      try {
        detail = (await response.json())?.error || null;
      } catch {
        detail = null;
      }
      throw new AgentConnectionError(response.status === 401 ? "signed_out" : "rejected",
        detail?.message || `The Agent backend refused the request (${response.status}).`, {status: response.status, code: detail?.code || null});
    }
    return response.status === 204 ? null : response.json();
  }

  authMode() {
    return this.request("/api/v1/auth/salesforce/mode", {anonymous: true});
  }

  /**
   * Starts Sign in with Salesforce. `loginHost` names the org's My Domain this browser is
   * logged in to (a hint: the backend uses it only if it is a Salesforce My Domain), so
   * Salesforce can recognize the existing login instead of asking for a password.
   */
  startSignIn(org = null, loginHost = null) {
    const body = {...(org ? {org} : {}), ...(loginHost ? {login_host: loginHost} : {})};
    return this.request("/api/v1/auth/salesforce/login", {method: "POST", anonymous: true, ...(Object.keys(body).length ? {body} : {})});
  }

  collectSignIn(state, loginNonce) {
    return this.request("/api/v1/auth/salesforce/session", {method: "POST", anonymous: true, body: {state, login_nonce: loginNonce}});
  }

  signOut() {
    return this.request("/api/v1/auth/salesforce/logout", {method: "POST"});
  }

  chat(message, conversationId = null) {
    return this.request("/api/v1/agent/chat", {method: "POST", body: {message, ...(conversationId ? {conversation_id: conversationId} : {})}});
  }

  confirm(actionId) {
    return this.request(`/api/v1/agent/actions/${encodeURIComponent(actionId)}/confirm`, {method: "POST"});
  }

  cancel(actionId) {
    return this.request(`/api/v1/agent/actions/${encodeURIComponent(actionId)}/cancel`, {method: "POST"});
  }

  /**
   * Extension mode: a backend session for the org this browser is logged in to. Only names and
   * Ids (org, user, username, My Domain) are sent; never this browser's Salesforce session.
   */
  openExtensionSession(identity) {
    return this.request("/api/v1/auth/extension/session", {method: "POST", anonymous: true, body: identity});
  }

  closeExtensionSession() {
    return this.request("/api/v1/auth/extension/logout", {method: "POST"});
  }

  /** Salesforce's answers to a run's requests (made by this extension); returns the run's next step. */
  sendResults(runId, results) {
    return this.request(`/api/v1/agent/runs/${encodeURIComponent(runId)}/results`, {method: "POST", body: {results}});
  }
}

/**
 * Follows a run to its answer: while the backend asks for Salesforce requests (extension mode),
 * `run(batch)` makes them here and their answers go back. Any other response is the answer.
 */
export async function followBrowserCalls(client, response, {run, maxSteps = 60} = {}) {
  let step = response;
  for (let count = 0; step?.status === "salesforce_calls"; count++) {
    if (count >= maxSteps) throw new AgentConnectionError("rejected", "The Agent asked for too many Salesforce requests. Try a narrower question.");
    step = await client.sendResults(step.run_id, await run(step));
  }
  return step;
}

/** Waits for a sign-in to finish (or fail, or time out), polling the backend. */
export async function waitForSignIn(client, {state, loginNonce}, {intervalMs = 1500, timeoutMs = 180_000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(), signal = null} = {}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (signal?.aborted) throw new AgentConnectionError("rejected", "Sign-in was cancelled.");
    const result = await client.collectSignIn(state, loginNonce);
    if (result?.status === "signed_in" && result.session_token) return result;
    await sleep(intervalMs);
  }
  throw new AgentConnectionError("rejected", "Sign-in did not finish in time. Try again.");
}

/**
 * Splits light markdown (paragraphs, "- " lists, **bold**, `code`) into plain parts
 * the UI renders as text nodes: answers never become HTML.
 */
export function markdownBlocks(text) {
  const blocks = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const item = line.match(/^\s*[-*]\s+(.*)$/);
    const parts = (item ? item[1] : line).split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean)
      .map(part => (/^\*\*[^*]+\*\*$/.test(part) ? {strong: part.slice(2, -2)}
      : /^`[^`]+`$/.test(part) ? {code: part.slice(1, -1)}
      : {text: part.replace(/`/g, "")}));
    if (item) {
      const last = blocks[blocks.length - 1];
      if (last?.type === "list") last.items.push(parts);
      else blocks.push({type: "list", items: [parts]});
    } else if (line.trim()) {
      blocks.push({type: "paragraph", parts});
    }
  }
  return blocks;
}
