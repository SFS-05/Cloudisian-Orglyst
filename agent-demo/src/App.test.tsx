import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, componentStates } from "./App";

afterEach(() => vi.restoreAllMocks());

const status = {
  mode: "REAL", provider: "mcp", agent_ready: true, salesforce_connected: true,
  mcp_connected: true, mcp_server: "Salesforce sobject-all", discovered_count: 8,
  allowed_count: 4, blocked_count: 4, exposed_tools: ["sf_schema"], limitations: [],
  model: { reachable: true, available: true, loaded: true, model: "Qwen3-1.7B", tool_calling: "advertised" },
};
const answer = {
  status: "complete", answer: "Account is a standard Salesforce object.", confirmed: [], inferred: [], evidence: [],
  tool_history: [{ tool: "sf_schema", mcp_server: "sobject-all", mcp_tool: "getObjectSchema", duration_ms: 12, status: "success", evidence_ids: [] }],
  limitations: [], conversation_id: "0c124db6-40d3-414d-95ba-16217e2f4313", model: status.model,
  timing: { backend_ms: 70, model_ms: 40, tool_ms: 12, mcp_ms: 12 },
};

describe("standalone agent demo", () => {
  it("renders the Salesforce-specific empty state", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Orglyst" })).toBeInTheDocument();
    expect(screen.getByText("What fields does the Account object have?")).toBeInTheDocument();
    expect(screen.getByText("Connect Salesforce to enable questions")).toBeInTheDocument();
    expect(screen.getByLabelText("Ask your Salesforce question")).toBeDisabled();
  });

  it("fills in a question handed over by the extension without sending it", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    window.history.replaceState(null, "", "/#ask=Why%20can't%20John%20edit%20Account%3F");
    render(<App />);
    expect(screen.getByLabelText("Ask your Salesforce question")).toHaveValue("Why can't John edit Account?");
    expect(window.location.hash).toBe("");
    const asked = fetchSpy.mock.calls.some(([url]) => String(url).includes("/agent/chat"));
    expect(asked).toBe(false);
  });

  it("names the cause when the backend refuses this page instead of asking to reconnect", async () => {
    // What a CORS rejection looks like to the page: fetch rejects with no detail.
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText(/Cannot reach the backend at http:\/\/127\.0\.0\.1:8000/)).toBeInTheDocument();
    expect(screen.getByText(/AGENT_DEMO_ORIGINS \(default http:\/\/localhost:5173\)/)).toBeInTheDocument();
    expect(screen.getByText("Waiting for the local backend")).toBeInTheDocument();
    expect(screen.queryByText("Connect Salesforce to enable questions")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Ask your Salesforce question")).toHaveAttribute("placeholder", "Waiting for the local backend...");
  });

  it("submits with Enter and renders safe tool activity and latency", async () => {
    let releaseChat: (() => void) | undefined;
    const chatGate = new Promise<void>((resolve) => { releaseChat = resolve; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/status")) return new Response(JSON.stringify(status));
      if (url.endsWith("/connections")) return new Response(JSON.stringify({ connections: [] }));
      if (url.endsWith("/chat") && init?.method === "POST") {
        await chatGate;
        return new Response(JSON.stringify(answer));
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("8 discovered · 4 allowed · 4 blocked")).toBeInTheDocument();
    expect(screen.getByText("Local backend authorized")).toBeInTheDocument();
    expect(screen.queryByLabelText("Development token")).not.toBeInTheDocument();
    const composer = screen.getByLabelText("Ask your Salesforce question");
    await user.type(composer, "Tell me about Account{Enter}");
    expect(screen.getByText("Analyzing your request...")).toBeInTheDocument();
    releaseChat?.();
    expect(await screen.findByText("Account is a standard Salesforce object.")).toBeInTheDocument();
    expect(screen.getByText("Checked Salesforce object metadata")).toBeInTheDocument();
    expect(screen.getByText(/backend 70 · model 40 · MCP 12/)).toBeInTheDocument();
  });

  it("detects backend-completed OAuth without relaying the authorization code", async () => {
    let salesforceConnected = false;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify({
          ...status,
          agent_ready: false,
          salesforce_connected: false,
          mcp_connected: false,
        }));
      }
      if (url.endsWith("/connections")) {
        return new Response(JSON.stringify({ connections: salesforceConnected ? [{
          connection_id: "c1",
          org_id: "00D000000000001",
          username: "admin@example.com",
          instance_url: "https://example.my.salesforce.com",
          status: "active",
        }] : [] }));
      }
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({
          authorization_url: "https://login.salesforce.com/services/oauth2/authorize",
          state: "expected-state",
        }));
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const acknowledge = vi.fn();
    const popup = {
      close: vi.fn(),
      postMessage: acknowledge,
      location: {} as Location,
    };
    Object.defineProperty(popup.location, "href", {
      set: () => {
        salesforceConnected = true;
        window.dispatchEvent(new MessageEvent("message", {
          origin: "http://localhost:8000",
          source: popup as unknown as Window,
          data: {
            type: "salesforce-oauth-connected",
          },
        }));
      },
    });
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("Local backend authorized");
    expect(screen.getByText("General chat is ready")).toBeInTheDocument();
    expect(screen.getByLabelText("Ask your Salesforce question")).toBeEnabled();
    await user.click(screen.getAllByRole("button", { name: "Connect Salesforce" })[0]);
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/callback?"))).toBe(false);
      expect(acknowledge).toHaveBeenCalledWith(
        { type: "salesforce-oauth-ack" },
        "http://localhost:8000",
      );
    });
    expect(await screen.findByText("admin@example.com")).toBeInTheDocument();
  });
});

describe("expired Salesforce authorization", () => {
  it("says why and offers Reconnect instead of looking connected", async () => {
    const reason = "Salesforce refused to renew this authorization (invalid_grant). Reconnect Salesforce.";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify({
          ...status,
          agent_ready: false, salesforce_connected: false, mcp_connected: false,
          salesforce_state: "error", mcp_state: "unavailable", ollama_state: "connected", agent_state: "degraded",
          mcp_platform_state: "connecting",
          mcp_servers: [{ server: "metadata-experts", role: "metadata", state: "idle", discovered: 0, allowed: 0, failure: null }],
          limitations: [reason],
        }));
      }
      if (url.endsWith("/connections")) {
        return new Response(JSON.stringify({ connections: [{
          connection_id: "c1", org_id: "00D000000000001", username: "admin@example.com",
          instance_url: "https://example.my.salesforce.com", status: "expired", last_error: reason,
        }] }));
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("Salesforce needs to be reconnected")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Reconnect Salesforce" })).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent("invalid_grant");
    expect(screen.queryByText("Open in Salesforce")).not.toBeInTheDocument();
    expect(screen.getByTestId("status-mcp-platform")).toHaveTextContent("Waiting for Salesforce");
    expect(screen.getByTestId("status-mcp-metadata")).toHaveTextContent("Waiting for Salesforce");
  });
});

describe("component status", () => {
  const ready = {
    ...status,
    salesforce_state: "connected", mcp_state: "connected", ollama_state: "connected", agent_state: "ready",
  } as const;
  const recovering = { ...ready, mcp_state: "reconnecting", agent_state: "degraded", mcp_connected: false, agent_ready: false } as const;

  it("maps each backend state to a distinct label", () => {
    expect(componentStates(ready as never)).toEqual([
      ["Salesforce", "ok", "Connected"], ["MCP Data", "ok", "Connected"], ["Ollama", "ok", "Connected"], ["Agent", "ok", "Ready"],
    ]);
    expect(componentStates(recovering as never)).toEqual([
      ["Salesforce", "ok", "Connected"], ["MCP Data", "warn", "Reconnecting"], ["Ollama", "ok", "Connected"], ["Agent", "warn", "Degraded"],
    ]);
    expect(componentStates({ ...ready, salesforce_state: "refreshing" } as never)[0]).toEqual(["Salesforce", "warn", "Refreshing"]);
    expect(componentStates({ ...ready, salesforce_state: "error", mcp_state: "unavailable", agent_state: "degraded" } as never).slice(0, 2)).toEqual([
      ["Salesforce", "error", "Error"], ["MCP Data", "error", "Unavailable"],
    ]);
  });

  it("shows recovery without dropping to not-ready, losing counts, access or chat", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // What the backend reports now; each step sets it before the next poll,
      // so the test does not depend on how many polls happened in between.
      let reported: Record<string, unknown> | "fail" = ready;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/status")) {
          if (reported === "fail") return new Response("{}", { status: 503 });
          return new Response(JSON.stringify(reported));
        }
        if (url.endsWith("/connections")) return new Response(JSON.stringify({ connections: [] }));
        if (url.endsWith("/chat") && init?.method === "POST") return new Response(JSON.stringify(answer));
        throw new Error(`Unexpected request ${url}`);
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<App />);
      await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
      await user.click(screen.getByRole("button", { name: "Apply" }));
      await screen.findByText("Ready");
      await user.type(screen.getByLabelText("Ask your Salesforce question"), "Tell me about Account{Enter}");
      expect(await screen.findByText("Account is a standard Salesforce object.")).toBeInTheDocument();

      reported = recovering;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await screen.findByText("Reconnecting")).toBeInTheDocument();
      expect(screen.getByText("Degraded")).toBeInTheDocument();
      expect(screen.queryByText("Not ready")).not.toBeInTheDocument();
      expect(screen.getByText("8 discovered · 4 allowed · 4 blocked")).toBeInTheDocument();
      expect(screen.getByLabelText("Ask your Salesforce question")).toBeEnabled();

      reported = "fail";
      await vi.advanceTimersByTimeAsync(3_000); // one failed poll keeps the last known status
      expect(screen.getByText("Local backend authorized")).toBeInTheDocument();
      expect(screen.getByText("Reconnecting")).toBeInTheDocument();
      expect(screen.queryByText("The local backend is not responding. Retrying automatically.")).not.toBeInTheDocument();

      reported = ready;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await screen.findByText("Ready")).toBeInTheDocument();
      expect(screen.getByText("Account is a standard Salesforce object.")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("action preview", () => {
  const ready = {
    ...status,
    salesforce_state: "connected", mcp_state: "connected", ollama_state: "connected", agent_state: "ready",
    mcp_platform_state: "connected", agent_mode: "full_agent",
  };
  const preview = {
    ...answer,
    status: "confirmation_required",
    answer: "Please review this change before it is made.",
    intent: "SALESFORCE_DELETE_RECORD",
    tool_history: [],
    pending_action: {
      action_id: "7b0c7a9e-6f4a-4f2b-9d57-2f1f5f6c0a11",
      action: "DELETE Account",
      target: "Demo Company (001000000000001AAA)",
      changes: [],
      risk: "DESTRUCTIVE",
      impact: "This will remove the record from active Salesforce data and place it in the Recycle Bin.",
      warnings: [],
      confirm_label: "Delete",
      expires_in_seconds: 600,
    },
  };
  const deleted = {
    ...answer,
    status: "complete",
    answer: "Account deleted successfully.",
    intent: "SALESFORCE_DELETE_RECORD",
    tool_history: [{ tool: "sf_delete", mcp_server: "sobject-all", mcp_tool: "deleteSobjectRecord", duration_ms: 20, status: "success", evidence_ids: [] }],
  };

  async function renderWithPreview(onAction: (url: string) => Response) {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/status")) return new Response(JSON.stringify(ready));
      if (url.endsWith("/connections")) return new Response(JSON.stringify({ connections: [] }));
      if (url.endsWith("/chat") && init?.method === "POST") return new Response(JSON.stringify(preview));
      if (url.includes("/actions/")) { calls.push(url); return onAction(url); }
      throw new Error(`Unexpected request ${url}`);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Development token"), "a-valid-local-token");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("Ready");
    await user.type(screen.getByLabelText("Ask your Salesforce question"), "Delete Demo Company{Enter}");
    await screen.findByLabelText("Action preview");
    return { user, calls };
  }

  it("shows the platform server and mode separately", async () => {
    await renderWithPreview(() => new Response("{}"));
    expect(screen.getByTestId("status-mcp-data")).toHaveTextContent("Connected");
    expect(screen.getByTestId("status-mcp-platform")).toHaveTextContent("Connected");
    expect(screen.getByText("full agent")).toBeInTheDocument();
    expect(screen.getByText("LOCAL DEMO · CHANGES NEED YOUR CONFIRMATION")).toBeInTheDocument();
    expect(screen.queryByText("LOCAL READ-ONLY DEMO")).not.toBeInTheDocument();
  });

  it("previews a destructive change and executes only after Delete is clicked, once", async () => {
    const { user, calls } = await renderWithPreview(() => new Response(JSON.stringify(deleted)));
    const card = screen.getByLabelText("Action preview");
    expect(card).toHaveTextContent("DELETE Account");
    expect(card).toHaveTextContent("Demo Company (001000000000001AAA)");
    expect(card).toHaveTextContent("DESTRUCTIVE");
    expect(screen.getByText("Awaiting your confirmation · nothing changed yet")).toBeInTheDocument();
    // The card replaces the text form of the same preview, so it is shown once.
    expect(screen.getByText("Review this change. Nothing changes in Salesforce until you confirm.")).toBeInTheDocument();
    expect(screen.queryByText("Please review this change before it is made.")).not.toBeInTheDocument();
    expect(calls).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Account deleted successfully.")).toBeInTheDocument();
    expect(calls).toEqual(["http://127.0.0.1:8000/api/v1/agent/actions/7b0c7a9e-6f4a-4f2b-9d57-2f1f5f6c0a11/confirm"]);
    // The decision is final: no second Delete button to click.
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.getByText("Confirmed")).toBeInTheDocument();
  });

  it("cancel calls the cancel endpoint and changes nothing", async () => {
    const cancelled = { ...answer, status: "cancelled", answer: "Cancelled: DELETE Account (Demo Company). Nothing was changed in Salesforce.", intent: "SALESFORCE_DELETE_RECORD", tool_history: [] };
    const { user, calls } = await renderWithPreview(() => new Response(JSON.stringify(cancelled)));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText(/Nothing was changed in Salesforce/)).toBeInTheDocument();
    expect(calls).toEqual(["http://127.0.0.1:8000/api/v1/agent/actions/7b0c7a9e-6f4a-4f2b-9d57-2f1f5f6c0a11/cancel"]);
    expect(screen.getByText("Cancelled · nothing changed")).toBeInTheDocument();
  });
});

describe("sign in with Salesforce", () => {
  const signedInStatus = {
    ...status,
    salesforce_state: "connected", mcp_state: "connected", ollama_state: "connected", agent_state: "ready",
  };
  const jyoti = {
    connection_id: "c2", org_id: "00D000000000002", username: "jyoti@second.example",
    instance_url: "https://second.my.salesforce.com", status: "active",
  };

  function signInBackend(collect: () => Response, orgs: Array<{ key: string; label: string }> = []) {
    const calls: Array<{ url: string; auth: string | null; body: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization");
      calls.push({ url, auth, body: typeof init?.body === "string" ? init.body : null });
      if (url.endsWith("/auth/salesforce/mode")) return new Response(JSON.stringify({ auth_mode: "salesforce", orgs }));
      if (url.endsWith("/auth/salesforce/login") && init?.method === "POST") {
        return new Response(JSON.stringify({
          authorization_url: "https://login.salesforce.com/services/oauth2/authorize?state=s-1",
          state: "sign-in-state-0123456789", login_nonce: "page-nonce-0123456789", expires_at: "2026-09-28T12:00:00Z",
        }));
      }
      if (url.endsWith("/auth/salesforce/session") && init?.method === "POST") return collect();
      if (url.endsWith("/auth/salesforce/logout") && init?.method === "POST") return new Response(JSON.stringify({ disconnected: 1 }));
      // Everything else needs this person's session.
      if (auth !== "Bearer sfs_jyoti-session") return new Response(JSON.stringify({ error: { code: "unauthenticated", message: "Authentication required." } }), { status: 401 });
      if (url.endsWith("/status")) return new Response(JSON.stringify(signedInStatus));
      if (url.endsWith("/connections")) return new Response(JSON.stringify({ connections: [jyoti] }));
      throw new Error(`Unexpected request ${url}`);
    });
    const popup = { close: vi.fn(), postMessage: vi.fn(), location: { href: "" } };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    return { calls, popup };
  }

  afterEach(() => sessionStorage.clear());

  it("signs a person in with their own account; no token to enter", async () => {
    let asked = 0;
    const { calls, popup } = signInBackend(() => {
      asked += 1;
      return new Response(JSON.stringify(asked === 1
        ? { status: "pending", session_token: null, expires_at: null, username: null }
        : { status: "signed_in", session_token: "sfs_jyoti-session", expires_at: "2026-09-28T20:00:00Z", username: "jyoti@second.example" }));
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("Each person signs in with their own Salesforce account. Nothing to enter here.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Development token")).not.toBeInTheDocument();
    expect(screen.getByText("Not signed in")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: "Connect Salesforce" })[0]);
    expect(popup.location.href).toBe("https://login.salesforce.com/services/oauth2/authorize?state=s-1");
    expect(await screen.findByText("Signed in with Salesforce", {}, { timeout: 4_000 })).toBeInTheDocument();
    expect(await screen.findByText("jyoti@second.example", { selector: "small" })).toBeInTheDocument();
    expect(sessionStorage.getItem("salesforce-inspector-ai-session")).toBe("sfs_jyoti-session");

    // The page asked with its own state and nonce, without any credential.
    const collects = calls.filter((c) => c.url.endsWith("/session"));
    expect(collects.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(collects[0].body ?? "{}")).toEqual({ state: "sign-in-state-0123456789", login_nonce: "page-nonce-0123456789" });
    expect(calls.filter((c) => /\/(mode|login|session)$/.test(c.url)).every((c) => c.auth === null)).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/status") && c.auth === "Bearer sfs_jyoti-session")).toBe(true);
  });

  it("lets a person choose their org when several are set up", async () => {
    const { calls } = signInBackend(
      () => new Response(JSON.stringify({ status: "pending", session_token: null, expires_at: null, username: null })),
      [{ key: "default", label: "Adam org" }, { key: "cloudisian", label: "Cloudisian" }],
    );
    const user = userEvent.setup();
    render(<App />);
    const chooser = await screen.findByLabelText("Your Salesforce org");
    await user.selectOptions(chooser, "cloudisian");
    await user.click(screen.getAllByRole("button", { name: "Connect Salesforce" })[0]);
    await vi.waitFor(() => expect(calls.some((c) => c.url.endsWith("/login"))).toBe(true));
    const login = calls.find((c) => c.url.endsWith("/login"));
    expect(JSON.parse(login?.body ?? "{}")).toEqual({ org: "cloudisian" });
    expect(localStorage.getItem("salesforce-inspector-ai-org")).toBe("cloudisian");
  });

  it("shows no org list when there is only one", async () => {
    signInBackend(() => new Response("{}", { status: 400 }));
    render(<App />);
    await screen.findByText("Not signed in");
    expect(screen.queryByLabelText("Your Salesforce org")).not.toBeInTheDocument();
  });

  it("says why a sign-in failed", async () => {
    const reason = "The account you logged in with belongs to a Salesforce org that has not installed this app.";
    signInBackend(() => new Response(JSON.stringify({ error: { code: "oauth_denied", message: reason } }), { status: 400 }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Not signed in");
    await user.click(screen.getAllByRole("button", { name: "Connect Salesforce" })[0]);
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByText("Salesforce login did not complete")).toBeInTheDocument();
    expect(sessionStorage.getItem("salesforce-inspector-ai-session")).toBeNull();
  });

  it("signing out forgets the session", async () => {
    sessionStorage.setItem("salesforce-inspector-ai-session", "sfs_jyoti-session");
    const { calls } = signInBackend(() => new Response("{}", { status: 400 }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Not signed in")).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith("/logout") && c.auth === "Bearer sfs_jyoti-session")).toBe(true);
    expect(sessionStorage.getItem("salesforce-inspector-ai-session")).toBeNull();
  });

  it("an ended session returns to Connect Salesforce", async () => {
    sessionStorage.setItem("salesforce-inspector-ai-session", "sfs_expired-session");
    signInBackend(() => new Response("{}", { status: 400 }));
    render(<App />);
    expect(await screen.findByText("Your sign-in ended. Select Connect Salesforce to sign in again.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Connect Salesforce" }).length).toBeGreaterThan(0);
    expect(sessionStorage.getItem("salesforce-inspector-ai-session")).toBeNull();
  });
});
