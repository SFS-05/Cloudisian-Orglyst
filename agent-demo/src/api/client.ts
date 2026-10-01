import type {
  AgentAnswer,
  AgentStatus,
  ApiErrorBody,
  AuthMode,
  ConnectionView,
  OrgChoice,
  SignInResult,
  SignInStart,
} from "./types";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code = "request_failed") {
    super(message);
  }
}

function normalizeBase(value: string): string {
  const url = new URL(value);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.protocol !== "http:") {
    throw new Error("The demo API must use an explicit local HTTP origin.");
  }
  return url.origin;
}

function sameLoopbackService(candidate: string, expected: string): boolean {
  const actual = new URL(candidate);
  const configured = new URL(expected);
  const loopback = new Set(["localhost", "127.0.0.1"]);
  return (
    actual.protocol === "http:"
    && configured.protocol === "http:"
    && loopback.has(actual.hostname)
    && loopback.has(configured.hostname)
    && (actual.port || "80") === (configured.port || "80")
  );
}

export class AgentApiClient {
  readonly baseUrl: string;

  constructor(baseUrl: string, private readonly token: string) {
    this.baseUrl = normalizeBase(baseUrl);
  }

  acceptsBackendOrigin(origin: string): boolean {
    try {
      return origin === this.baseUrl || sameLoopbackService(origin, this.baseUrl);
    } catch {
      return false;
    }
  }

  private async request<T>(path: string, init: RequestInit = {}, anonymous = false): Promise<T> {
    if (!anonymous && !this.token) throw new ApiError("Enter the local development access token.", 401);
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        ...init,
        headers: {
          ...(anonymous ? {} : { Authorization: `Bearer ${this.token}` }),
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
    } catch {
      // The browser hides why (backend down, or this page's origin not allowed
      // by the backend's CORS list), so name both causes.
      const page = globalThis.location?.origin ?? "this page";
      throw new ApiError(
        `Cannot reach the backend at ${this.baseUrl} from ${page}. Check that the backend is running, `
          + "and open the demo at an address listed in AGENT_DEMO_ORIGINS (default http://localhost:5173).",
        0,
        "backend_unreachable",
      );
    }
    if (!response.ok) {
      let body: ApiErrorBody = {};
      try {
        body = (await response.json()) as ApiErrorBody;
      } catch {
        // The public error below intentionally avoids reflecting raw upstream text.
      }
      throw new ApiError(
        body.error?.message ?? `The backend request failed (${response.status}).`,
        response.status,
        body.error?.code,
      );
    }
    return (await response.json()) as T;
  }

  status(): Promise<AgentStatus> {
    return this.request("/api/v1/agent/status");
  }

  // --- Sign in with Salesforce (no session exists yet for these) ---------------

  authMode(): Promise<{ auth_mode: AuthMode; orgs?: OrgChoice[] }> {
    return this.request("/api/v1/auth/salesforce/mode", {}, true);
  }

  /** `org`: which org's login app to use, when the backend lists several. */
  startSignIn(org?: string): Promise<SignInStart> {
    return this.request(
      "/api/v1/auth/salesforce/login",
      { method: "POST", ...(org ? { body: JSON.stringify({ org }) } : {}) },
      true,
    );
  }

  /** This page's sign-in result: pending, signed in, or an error saying why. */
  collectSignIn(state: string, loginNonce: string): Promise<SignInResult> {
    return this.request(
      "/api/v1/auth/salesforce/session",
      { method: "POST", body: JSON.stringify({ state, login_nonce: loginNonce }) },
      true,
    );
  }

  signOut(): Promise<{ disconnected: number }> {
    return this.request("/api/v1/auth/salesforce/logout", { method: "POST" });
  }

  connections(): Promise<{ connections: ConnectionView[] }> {
    return this.request("/api/v1/auth/salesforce/connections");
  }

  startSalesforce(): Promise<{ authorization_url: string; state: string }> {
    return this.request("/api/v1/auth/salesforce/start");
  }

  async completeSalesforce(callbackUrl: string, expectedState: string): Promise<unknown> {
    const callback = new URL(callbackUrl);
    if (
      !this.acceptsBackendOrigin(callback.origin)
      || callback.pathname !== "/api/v1/auth/salesforce/complete"
    ) {
      throw new ApiError("Rejected an unexpected Salesforce callback origin.", 400);
    }
    if (callback.searchParams.get("state") !== expectedState) {
      throw new ApiError("Salesforce callback state did not match.", 400);
    }
    const query = new URLSearchParams();
    for (const key of ["state", "code", "error"] as const) {
      const value = callback.searchParams.get(key);
      if (value) query.set(key, value);
    }
    return await this.request(`/api/v1/auth/salesforce/callback?${query.toString()}`);
  }

  /** Execute exactly the previewed change. Repeats return the same result. */
  confirmAction(actionId: string): Promise<AgentAnswer> {
    return this.request(`/api/v1/agent/actions/${encodeURIComponent(actionId)}/confirm`, { method: "POST" });
  }

  cancelAction(actionId: string): Promise<AgentAnswer> {
    return this.request(`/api/v1/agent/actions/${encodeURIComponent(actionId)}/cancel`, { method: "POST" });
  }

  chat(message: string, conversationId: string | null): Promise<AgentAnswer> {
    return this.request("/api/v1/agent/chat", {
      method: "POST",
      body: JSON.stringify({ message, ...(conversationId ? { conversation_id: conversationId } : {}) }),
    });
  }
}
