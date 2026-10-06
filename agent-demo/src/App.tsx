import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { AgentApiClient, ApiError } from "./api/client";
import type { AgentAnswer, AgentStatus, AuthMode, ConnectionView, OrgChoice, PendingAction } from "./api/types";
import { safeActivity, visibleText } from "./security";

type ChatItem =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "agent"; answer: AgentAnswer; frontendMs: number };

const API_BASE = import.meta.env.VITE_AGENT_API_BASE_URL ?? "http://127.0.0.1:8000";
const STARTER_QUESTIONS: Array<[IconName, string]> = [
  ["database", "What fields does the Account object have?"],
  ["list", "Show me the first 10 Accounts."],
  ["chart", "How many open Opportunities do we have?"],
];
const THEME_KEY = "salesforce-inspector-ai-theme";
const DEV_TOKEN = import.meta.env.VITE_AGENT_DEV_BEARER_TOKEN ?? "";
// Sign in with Salesforce: this tab's backend session (not a Salesforce token).
// Per tab, so a reload keeps you signed in and closing the tab forgets it.
const SESSION_KEY = "salesforce-inspector-ai-session";
// The org this browser last signed in to, when the backend offers several.
const ORG_KEY = "salesforce-inspector-ai-org";

// --- icons (inline, stroke-only; no icon font or external request) ---------------

const ICONS = {
  cloud: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z",
  database: "M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3Z M3 6v12c0 1.66 4.03 3 9 3s9-1.34 9-3V6 M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3",
  layers: "M12 2 2 7l10 5 10-5-10-5Z M2 17l10 5 10-5 M2 12l10 5 10-5",
  cpu: "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M9 9h6v6H9Z M9 1v3 M15 1v3 M9 20v3 M15 20v3 M20 9h3 M20 14h3 M1 9h3 M1 14h3",
  sparkles: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z M5 2l.6 1.4L7 4l-1.4.6L5 6l-.6-1.4L3 4l1.4-.6Z",
  send: "M22 2 11 13 M22 2l-7 20-4-9-9-4Z",
  plus: "M12 5v14 M5 12h14",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M6.3 17.7l-1.4 1.4 M19.1 4.9l-1.4 1.4",
  moon: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z",
  copy: "M9 9h11v11H9Z M5 15H4V4h11v1",
  retry: "M3 12a9 9 0 0 1 15.5-6.2L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15.5 6.2L3 16 M3 21v-5h5",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z M9 12l2 2 4-4",
  check: "M20 6 9 17l-5-5",
  x: "M18 6 6 18 M6 6l12 12",
  arrow: "M5 12h14 M13 5l7 7-7 7",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7 M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  key: "M15 7a4 4 0 1 1-3.9 5H3v3h3v3h3v-3h2.1A4 4 0 0 1 15 7Z",
  list: "M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01",
  chart: "M3 3v18h18 M7 16v-4 M12 16V8 M17 16v-7",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M21 21l-4.3-4.3",
  edit: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  alert: "M12 9v4 M12 17h.01 M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
} as const;
type IconName = keyof typeof ICONS;

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

/** The agent's face: a living orb. It spins while the agent works. */
function Orb({ state = "idle", size = "md" }: { state?: "idle" | "thinking" | "offline"; size?: "sm" | "md" | "lg" }) {
  return (
    <span className={`orb orb-${size} orb-${state}`} aria-hidden="true">
      <span className="orb-core"><Icon name="sparkles" size={size === "lg" ? 34 : size === "md" ? 16 : 14} /></span>
    </span>
  );
}

type Tone = "ok" | "warn" | "error" | "off";

function Dot({ active, tone }: { active?: boolean; tone?: Tone }) {
  const resolved: Tone = tone ?? (active ? "ok" : "off");
  return <span className={`dot ${resolved}`} data-tone={resolved} aria-hidden="true" />;
}

export function componentStates(status: AgentStatus | null): Array<[string, Tone, string]> {
  const salesforce = status?.salesforce_state ?? (status?.salesforce_connected ? "connected" : "disconnected");
  const mcp = status?.mcp_state ?? (status?.mcp_connected ? "connected" : "unavailable");
  const ollama = status?.ollama_state ?? (status?.model.reachable && status?.model.available ? "connected" : "disconnected");
  const agent = status?.agent_state ?? (status?.agent_ready ? "ready" : "degraded");
  const platform = status?.mcp_platform_state ?? "not_configured";
  const salesforceRow: [Tone, string] = {
    connected: ["ok", "Connected"] as [Tone, string],
    refreshing: ["warn", "Refreshing"] as [Tone, string],
    error: ["error", "Error"] as [Tone, string],
    disconnected: ["off", "Not connected"] as [Tone, string],
  }[salesforce];
  const mcpRow: [Tone, string] = {
    connected: ["ok", "Connected"] as [Tone, string],
    connecting: ["warn", "Connecting"] as [Tone, string],
    reconnecting: ["warn", "Reconnecting"] as [Tone, string],
    // Grey only when Salesforce was never connected; otherwise it is a real outage.
    unavailable: [salesforce === "disconnected" ? "off" : "error", "Unavailable"] as [Tone, string],
  }[mcp];
  const agentRow: [Tone, string] = {
    ready: ["ok", "Ready"] as [Tone, string],
    degraded: ["warn", "Degraded"] as [Tone, string],
    error: ["error", "Error"] as [Tone, string],
  }[agent];
  // Direct access reaches the Salesforce REST API itself; MCP is the opt-in provider.
  const dataLabel = status?.provider === "direct" ? "Salesforce API" : "MCP Data";
  if (!status) {
    return [["Salesforce", "off", "Checking…"], [dataLabel, "off", "Checking…"], ["Ollama", "off", "Checking…"], ["Agent", "off", "Checking…"]];
  }
  // Secondary servers cannot connect without Salesforce: say so, not "Connecting".
  const salesforceUp = salesforce === "connected" || salesforce === "refreshing";
  const waiting: [Tone, string] = ["off", "Waiting for Salesforce"];
  const platformStates: Record<string, [Tone, string]> = {
    connected: ["ok", "Connected"],
    connecting: ["warn", "Connecting"],
    reconnecting: ["warn", "Reconnecting"],
    unavailable: ["error", "Unavailable"],
  };
  const platformRow: [Tone, string] = !salesforceUp ? waiting : platformStates[platform] ?? ["off", platform];
  return [
    ["Salesforce", ...salesforceRow],
    [dataLabel, ...(salesforce === "error" && mcp !== "unavailable" ? waiting : mcpRow)],
    ...(platform === "not_configured" ? [] : [["MCP Platform", ...platformRow] as [string, Tone, string]]),
    // Further Hosted MCP servers (metadata / API context), when configured.
    ...(status.mcp_servers ?? [])
      .filter((server) => server.role === "metadata" || server.role === "api_context")
      .map((server): [string, Tone, string] => [
        server.role === "metadata" ? "MCP Metadata" : "MCP API Context",
        ...(!salesforceUp
          ? waiting
          : server.state === "connected"
            ? (["ok", "Connected"] as [Tone, string])
            : server.state === "unavailable"
              ? (["error", "Unavailable"] as [Tone, string])
              : (["warn", "Connecting"] as [Tone, string])),
      ]),
    ["Ollama", ollama === "connected" ? "ok" : "error", ollama === "connected" ? "Connected" : "Disconnected"],
    ["Agent", ...agentRow],
  ];
}

const ROW_ICONS: Record<string, IconName> = {
  Salesforce: "cloud",
  "MCP Data": "database",
  "Salesforce API": "database",
  "MCP Platform": "layers",
  "MCP Metadata": "layers",
  "MCP API Context": "search",
  Ollama: "cpu",
  Agent: "sparkles",
};

function StatusPanel({ status }: { status: AgentStatus | null }) {
  const rows = componentStates(status);
  return (
    <section className="panel status-panel" aria-label="Runtime status">
      <div className="panel-title"><span>System</span><span className="live"><Dot tone={status ? "ok" : "off"} />Live</span></div>
      <div className="status-grid">
        {rows.map(([label, tone, detail]) => (
          <div className={`status-item tone-${tone}`} key={label} data-testid={`status-${label.toLowerCase().replace(/\s+/g, "-")}`}>
            <span className="status-label"><span className="status-icon"><Icon name={ROW_ICONS[label] ?? "sparkles"} size={14} /></span>{label}</span><strong><Dot tone={tone} />{detail}</strong>
          </div>
        ))}
        <div className="status-item"><span className="status-label"><span className="status-icon"><Icon name="cpu" size={14} /></span>Model</span><strong className="model-name">{status?.model.model ?? "Not detected"}</strong></div>
        {status?.agent_mode && <div className="status-item"><span className="status-label"><span className="status-icon"><Icon name="shield" size={14} /></span>Mode</span><strong className={`mode-chip mode-${status.agent_mode}`}>{status.agent_mode.replace("_", " ")}</strong></div>}
      </div>
      <div className="mcp-summary">
        <span>{status?.mcp_server ?? "Salesforce"}</span>
        <span>{status ? `${status.discovered_count} discovered · ${status.allowed_count} allowed · ${status.blocked_count} blocked` : "Waiting for status"}</span>
      </div>
    </section>
  );
}

const FAILURE_HINTS: Record<string, string> = {
  AUTH_FAILURE: "Salesforce authorization needs attention — reconnect Salesforce, then retry.",
  MCP_TRANSPORT_FAILURE: "The Salesforce MCP session dropped. It reconnects automatically — retry.",
  MCP_TIMEOUT: "Salesforce MCP was slow to respond — retry.",
  MCP_INITIALIZATION_FAILURE: "Salesforce MCP could not start a session.",
  TOOL_NOT_FOUND: "A Salesforce read capability was unavailable — retry in a moment.",
  SALESFORCE_QUERY_FAILURE: "Salesforce rejected the read query.",
  TOOL_FAILURE: "Salesforce could not complete this request — retry.",
  AUTHORIZATION_ERROR: "Not permitted — by the agent's policy or by your Salesforce permissions.",
  SCHEMA_ERROR: "Salesforce did not return a schema for that object.",
  VALIDATION_ERROR: "The request needs a correction before anything can change.",
  RECORD_NOT_FOUND: "No matching record was found — check the exact name.",
  AMBIGUOUS_TARGET: "Several records match — name the one you mean.",
  CONFIRMATION_REQUIRED: "This change needs your confirmation.",
  PLATFORM_ACTION_UNAVAILABLE: "That Setup capability is not available through the connected Salesforce MCP servers.",
  VERIFICATION_FAILED: "Salesforce accepted the request but the result could not be verified — check the record.",
};
const OK_TRACE = new Set(["success", "partial", "cached"]);

function ActionPreview({ action, decided, busy, onDecide }: {
  action: PendingAction;
  decided: string | undefined;
  busy: boolean;
  onDecide: (actionId: string, decision: "confirm" | "cancel") => void;
}) {
  const risk = action.risk.toLowerCase();
  return (
    <section className={`action-preview risk-${risk}`} aria-label="Action preview">
      <div className="action-head"><span className="action-icon"><Icon name={risk === "destructive" ? "alert" : "edit"} size={15} /></span><span className="action-kicker">Proposed change</span><span className={`risk-badge risk-${risk}`}>{action.risk}</span></div>
      <dl>
        <dt>Action</dt><dd>{visibleText(action.action)}</dd>
        <dt>Target</dt><dd>{visibleText(action.target)}</dd>
        {action.changes.length > 0 && <><dt>Changes</dt><dd>{action.changes.map((change, i) => <div key={i}>{visibleText(change)}</div>)}</dd></>}
      </dl>
      <p className="action-impact">{visibleText(action.impact)}</p>
      {action.warnings.map((warning, i) => <p className="action-warning" role="alert" key={i}>⚠ {visibleText(warning)}</p>)}
      {decided
        ? <p className={`action-decided ${decided}`}>{decided === "confirm" ? "Confirmed" : "Cancelled"}</p>
        : <div className="action-buttons">
            <button className={risk === "destructive" ? "danger" : "primary"} disabled={busy} onClick={() => onDecide(action.action_id, "confirm")}>{visibleText(action.confirm_label)}</button>
            <button className="ghost" disabled={busy} onClick={() => onDecide(action.action_id, "cancel")}>Cancel</button>
          </div>}
    </section>
  );
}

function sourceOf(answer: AgentAnswer, pending: boolean): [string, string, IconName] {
  if (answer.intent === "GENERAL") return ["general", "General answer · Salesforce not queried", "sparkles"];
  if (pending) return ["pending", "Awaiting your confirmation · nothing changed yet", "shield"];
  if (answer.status === "cancelled") return ["cancelled", "Cancelled · nothing changed", "x"];
  if (answer.failure === "PLATFORM_ACTION_UNAVAILABLE") return ["unverified", "Not available through the connected capabilities · nothing changed", "alert"];
  if (answer.status === "unavailable") return ["unverified", "Salesforce · not verified", "alert"];
  return ["salesforce", "Verified from your Salesforce org", "check"];
}

function AnswerCard({ item, onRetry, decided, busy, onDecide }: {
  item: Extract<ChatItem, { role: "agent" }>;
  onRetry: () => void;
  decided: string | undefined;
  busy: boolean;
  onDecide: (actionId: string, decision: "confirm" | "cancel") => void;
}) {
  const { answer } = item;
  const pending = answer.status === "confirmation_required" ? answer.pending_action : null;
  const hint = answer.failure ? FAILURE_HINTS[answer.failure] : undefined;
  const confirmed = answer.evidence.filter((evidence) => evidence.grounding === "confirmed");
  const unknown = answer.evidence.filter((evidence) => evidence.grounding === "unknown" || evidence.completeness === "unavailable");
  const [sourceTone, sourceText, sourceIcon] = sourceOf(answer, Boolean(pending));
  return (
    <article className="message agent-message">
      <Orb size="sm" />
      <div className="agent-content">
        <div className="message-head">
          <span className="message-label">Agent</span>
          {answer.intent && <span className={`answer-source ${sourceTone}`}><Icon name={sourceIcon} size={12} />{sourceText}</span>}
        </div>
        {answer.tool_history.length > 0 && (
          <ol className="activity-list" aria-label="Completed activity">
            {answer.tool_history.map((trace, index) => (
              <li key={`${trace.tool}-${index}`} className={OK_TRACE.has(trace.status) ? "ok" : "failed"}>
                <span className="step-icon"><Icon name={OK_TRACE.has(trace.status) ? "check" : "x"} size={11} /></span>
                <span className="step-text">{safeActivity(trace.tool)}</span>
                <small>{trace.status === "cached" ? "cached" : `${Math.round(trace.duration_ms)} ms`}</small>
              </li>
            ))}
          </ol>
        )}
        {pending ? (
          // The card is the structured form of the text preview; show it once, up front.
          <>
            <div className="answer-body"><p>Review this change. Nothing changes in Salesforce until you confirm.</p></div>
            <ActionPreview action={pending} decided={decided} busy={busy} onDecide={onDecide} />
          </>
        ) : (
          <div className="answer-body">
            <ReactMarkdown components={{
              a: ({ children }) => <span>{children}</span>,
              code: ({ children }) => <code>{children}</code>,
            }}>{visibleText(answer.answer)}</ReactMarkdown>
          </div>
        )}
        {!pending && (confirmed.length > 0 || answer.confirmed.length > 0 || answer.inferred.length > 0 || unknown.length > 0) && (
          <div className="grounding-grid">
            <div className="ground confirmed"><h4>Confirmed</h4>{answer.confirmed.length ? answer.confirmed.map((c, i) => <p key={i}>{visibleText(c.text)}</p>) : confirmed.length ? confirmed.map((e) => <p key={e.evidence_id}>{visibleText(e.claim ?? "Verified result retrieved")}</p>) : <p className="none">None</p>}</div>
            <div className="ground inferred"><h4>Inferred</h4>{answer.inferred.length ? answer.inferred.map((c, i) => <p key={i}>{visibleText(c.text)}</p>) : <p className="none">None</p>}</div>
            <div className="ground unknown"><h4>Unknown</h4>{unknown.length ? unknown.map((e) => <p key={e.evidence_id}>{e.limitations.map(visibleText).join(" ") || "Coverage unavailable"}</p>) : <p className="none">None</p>}</div>
          </div>
        )}
        {answer.evidence.length > 0 && (
          <details className="evidence"><summary>Evidence ({answer.evidence.length})</summary>
            {answer.evidence.map((e) => <div className="evidence-row" key={e.evidence_id}><strong>{e.source_identifier}</strong><span>{e.completeness}</span><p>{visibleText(e.provenance)}</p></div>)}
          </details>
        )}
        {hint && <div className="failure-hint" role="status"><Icon name="alert" size={14} />{hint}</div>}
        {answer.limitations.length > 0 && <details><summary>Limitations ({answer.limitations.length})</summary><ul>{answer.limitations.map((text, i) => <li key={i}>{visibleText(text)}</li>)}</ul></details>}
        <div className="message-actions">
          <button className="ghost small" onClick={() => void navigator.clipboard?.writeText(visibleText(answer.answer))}><Icon name="copy" size={13} />Copy</button>
          <button className="ghost small" onClick={onRetry}><Icon name="retry" size={13} />Retry</button>
          <span className="latency">Total {Math.round(item.frontendMs)} ms · backend {Math.round(answer.timing.backend_ms)} · model {Math.round(answer.timing.model_ms)} · MCP {Math.round(answer.timing.mcp_ms)}{answer.timing.router_ms !== undefined ? ` · router ${Math.round(answer.timing.router_ms)}` : ""}</span>
        </div>
      </div>
    </article>
  );
}

function readTheme(): boolean {
  try {
    return localStorage.getItem(THEME_KEY) !== "light";
  } catch {
    return true;
  }
}

function readSession(): string {
  try {
    return sessionStorage.getItem(SESSION_KEY) ?? "";
  } catch {
    return "";
  }
}

function readOrg(): string {
  try {
    return localStorage.getItem(ORG_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeOrg(value: string): void {
  try {
    localStorage.setItem(ORG_KEY, value);
  } catch {
    // Only a convenience: the list still works without it.
  }
}

/**
 * A question handed over by the browser extension ("#ask=..."): filled in,
 * never sent automatically, so the person reads it and any change still
 * goes through confirmation. The fragment is removed so a reload does not
 * bring it back.
 */
export function takeHandedQuestion(): string {
  try {
    const match = window.location.hash.match(/^#ask=(.*)$/s);
    if (!match) return "";
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return decodeURIComponent(match[1]).trim().slice(0, 2000);
  } catch {
    return "";
  }
}

function writeSession(value: string): void {
  try {
    if (value) sessionStorage.setItem(SESSION_KEY, value);
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Storage can be unavailable (private windows); the session then lasts until reload.
  }
}

export function App() {
  const [tokenInput, setTokenInput] = useState(DEV_TOKEN);
  const [token, setToken] = useState(DEV_TOKEN);
  // Development (one shared local token) until the backend says otherwise.
  const [authMode, setAuthMode] = useState<AuthMode>("development");
  const [modeKnown, setModeKnown] = useState(false);
  // Orgs with their own login app; a person picks theirs before logging in.
  const [orgs, setOrgs] = useState<OrgChoice[]>([]);
  const [orgKey, setOrgKey] = useState(readOrg);
  const [accessVerified, setAccessVerified] = useState(false);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [question, setQuestion] = useState(takeHandedQuestion);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [lastQuestion, setLastQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // A failed Salesforce login is not a failed request: it gets its own title and action.
  const [loginFailed, setLoginFailed] = useState(false);
  const [oauthState, setOauthState] = useState("");
  // Dark by default: an agent console. The choice is remembered per browser.
  const [dark, setDark] = useState(readTheme);
  // Decisions already taken per action: buttons lock so a click cannot repeat.
  const [decisions, setDecisions] = useState<Record<string, "confirm" | "cancel">>({});
  const endRef = useRef<HTMLDivElement>(null);
  const oauthStateRef = useRef("");
  const oauthCompletingRef = useRef(false);
  // Active connections when the popup opened (see detectCompletedConnection).
  const activeAtStartRef = useRef<Set<string>>(new Set());
  const client = useMemo(() => new AgentApiClient(API_BASE, token), [token]);
  const pollingRef = useRef(false);
  const pollFailuresRef = useRef(0);
  // The sign-in in progress: its state and the nonce only this page holds.
  const signInRef = useRef<{ state: string; nonce: string } | null>(null);
  const collectingRef = useRef(false);
  const collectSignInRef = useRef<() => Promise<void>>(async () => {});
  const signedIn = authMode === "salesforce" && Boolean(token);

  useEffect(() => {
    let stopped = false;
    let retry: number | undefined;
    const detect = async () => {
      try {
        const { auth_mode: mode, orgs: offered = [] } = await new AgentApiClient(API_BASE, "").authMode();
        if (stopped) return;
        setAuthMode(mode);
        setOrgs(offered);
        setOrgKey((current) => (offered.some((org) => org.key === current) ? current : offered[0]?.key ?? ""));
        if (mode === "salesforce") setToken(readSession());
        setModeKnown(true);
      } catch {
        // Backend down or older: behave as before, and look again shortly.
        if (stopped) return;
        setModeKnown(true);
        retry = window.setTimeout(() => void detect(), 5_000);
      }
    };
    void detect();
    return () => { stopped = true; window.clearTimeout(retry); };
  }, []);

  const endSession = useCallback((message: string) => {
    writeSession("");
    setToken("");
    setStatus(null);
    setConnections([]);
    setAccessVerified(false);
    setError(message);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, dark ? "dark" : "light");
    } catch {
      // Storage can be unavailable (private windows); the toggle still works.
    }
  }, [dark]);

  const refresh = useCallback(async () => {
    if (!modeKnown || !token || pollingRef.current) return;
    pollingRef.current = true;
    try {
      const [nextStatus, nextConnections] = await Promise.all([client.status(), client.connections()]);
      setStatus(nextStatus);
      setConnections(nextConnections.connections);
      setAccessVerified(true);
      if (pollFailuresRef.current > 0) setError("");
      pollFailuresRef.current = 0;
    } catch (caught) {
      pollFailuresRef.current += 1;
      if (caught instanceof ApiError && caught.status === 401 && authMode === "salesforce") {
        // Sessions end with sign-out, expiry, or a backend restart.
        endSession("Your sign-in ended. Select Connect Salesforce to sign in again.");
      } else if (caught instanceof ApiError && (caught.status === 401 || caught.status === 403)) {
        // Only an explicit rejection means the token is wrong.
        setAccessVerified(false);
        setError(caught.message);
      } else if (caught instanceof ApiError && caught.code === "backend_unreachable") {
        // Unreachable is not "slow": say why straight away.
        setError(caught.message);
      } else if (pollFailuresRef.current >= 2) {
        // One slow poll is not an outage; keep the last known status visible.
        setError("The local backend is not responding. Retrying automatically.");
      }
    } finally {
      pollingRef.current = false;
    }
  }, [authMode, client, endSession, modeKnown, token]);

  useEffect(() => {
    void refresh();
    const poll = window.setInterval(() => void refresh(), 3_000);
    return () => window.clearInterval(poll);
  }, [refresh]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, loading]);
  useEffect(() => {
    const receive = async (event: MessageEvent) => {
      if (!client.acceptsBackendOrigin(event.origin)) return;
      const expectedState = oauthStateRef.current;
      if (!expectedState || oauthCompletingRef.current) return;
      if (event.data?.type === "salesforce-login-complete") {
        // A hint only: the result is collected with this page's nonce (below).
        (event.source as Window | null)?.postMessage(
          { type: "salesforce-oauth-ack" },
          event.origin,
        );
        void collectSignInRef.current();
        return;
      }
      if (event.data?.type === "salesforce-oauth-failed") {
        (event.source as Window | null)?.postMessage(
          { type: "salesforce-oauth-ack" },
          event.origin,
        );
        signInRef.current = null;
        oauthStateRef.current = "";
        setOauthState("");
        setLoginFailed(true);
        setError(visibleText(String(event.data.message || "Salesforce authorization failed.")));
        return;
      }
      if (event.data?.type === "salesforce-oauth-connected") {
        (event.source as Window | null)?.postMessage(
          { type: "salesforce-oauth-ack" },
          event.origin,
        );
        oauthStateRef.current = "";
        setOauthState("");
        await refresh();
        return;
      }
      if (event.data?.type !== "salesforce-oauth-callback") return;
      oauthCompletingRef.current = true;
      try {
        await client.completeSalesforce(String(event.data.callbackUrl), expectedState);
        await refresh();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Salesforce connection failed.");
      } finally {
        (event.source as Window | null)?.postMessage(
          { type: "salesforce-oauth-ack" },
          event.origin,
        );
        oauthStateRef.current = "";
        oauthCompletingRef.current = false;
        setOauthState("");
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [client, refresh]);

  useEffect(() => {
    // Sign-in mode collects its own result (collectSignIn) instead.
    if (!oauthState || !token || authMode === "salesforce") return;
    let stopped = false;
    const detectCompletedConnection = async () => {
      try {
        const next = await client.connections();
        // An old expired grant must not count: only one that became active
        // (or was renewed) since the popup opened finishes the wait.
        const renewed = next.connections.some(
          (item) => item.status === "active" && !activeAtStartRef.current.has(`${item.connection_id}|${item.updated_at ?? ""}`),
        );
        if (stopped || !renewed) return;
        oauthStateRef.current = "";
        setOauthState("");
        await refresh();
      } catch {
        // The normal status refresh presents backend errors. Polling remains
        // silent so a transient request cannot replace a useful OAuth message.
      }
    };
    void detectCompletedConnection();
    const poll = window.setInterval(() => void detectCompletedConnection(), 750);
    return () => { stopped = true; window.clearInterval(poll); };
  }, [authMode, client, oauthState, refresh, token]);

  // Sign in with Salesforce: ask the backend for this page's result. It works
  // even when the login window cannot message this page.
  const collectSignIn = useCallback(async () => {
    const pending = signInRef.current;
    if (!pending || collectingRef.current) return;
    collectingRef.current = true;
    const finish = () => {
      signInRef.current = null;
      oauthStateRef.current = "";
      setOauthState("");
    };
    try {
      const result = await client.collectSignIn(pending.state, pending.nonce);
      if (signInRef.current !== pending || result.status !== "signed_in" || !result.session_token) return;
      finish();
      writeSession(result.session_token);
      setError("");
      setLoginFailed(false);
      setToken(result.session_token);
    } catch (caught) {
      // A backend blip is not a failed login: keep waiting.
      if (signInRef.current !== pending || (caught instanceof ApiError && caught.code === "backend_unreachable")) return;
      finish();
      setLoginFailed(true);
      setError(caught instanceof ApiError ? visibleText(caught.message) : "Salesforce sign-in did not complete.");
    } finally {
      collectingRef.current = false;
    }
  }, [client]);
  collectSignInRef.current = collectSignIn;

  useEffect(() => {
    if (!oauthState || authMode !== "salesforce") return;
    void collectSignIn();
    const poll = window.setInterval(() => void collectSignIn(), 1_000);
    return () => window.clearInterval(poll);
  }, [authMode, collectSignIn, oauthState]);

  const signIn = async () => {
    setError("");
    setLoginFailed(false);
    // Opened before any await so the browser treats it as the click's popup.
    const popup = window.open("about:blank", "salesforce-oauth", "popup,width=620,height=760");
    if (!popup) { setError("Allow popups for localhost to connect Salesforce."); return; }
    try {
      const started = await client.startSignIn(orgs.length > 1 ? orgKey : undefined);
      signInRef.current = { state: started.state, nonce: started.login_nonce };
      oauthStateRef.current = started.state;
      setOauthState(started.state);
      popup.location.href = started.authorization_url;
    } catch (caught) {
      signInRef.current = null;
      oauthStateRef.current = "";
      setOauthState("");
      popup.close();
      setError(caught instanceof Error ? caught.message : "Could not start Salesforce sign-in.");
    }
  };

  const signOut = async () => {
    try {
      await client.signOut();
    } catch {
      // Signing out locally still forgets the session; the backend's expires.
    }
    setMessages([]);
    setConversationId(null);
    setDecisions({});
    endSession("");
  };

  const connect = () => (authMode === "salesforce" ? signIn() : connectOrg());

  const connectOrg = async () => {
    setError("");
    setLoginFailed(false);
    activeAtStartRef.current = new Set(
      connections
        .filter((item) => item.status === "active")
        .map((item) => `${item.connection_id}|${item.updated_at ?? ""}`),
    );
    const popup = window.open("about:blank", "salesforce-oauth", "popup,width=620,height=760");
    if (!popup) { setError("Allow popups for localhost to connect Salesforce."); return; }
    try {
      const started = await client.startSalesforce();
      oauthStateRef.current = started.state;
      setOauthState(started.state);
      popup.location.href = started.authorization_url;
    } catch (caught) {
      oauthStateRef.current = "";
      setOauthState("");
      popup.close();
      setError(caught instanceof Error ? caught.message : "Could not start Salesforce authorization.");
    }
  };

  // Salesforce questions need a Salesforce connection; MCP recovery is automatic
  // server-side, so a reconnecting MCP session does not block asking.
  const salesforceState = status?.salesforce_state ?? (status?.salesforce_connected ? "connected" : "disconnected");
  const canAskOrg = status?.salesforce_state
    ? (salesforceState === "connected" || salesforceState === "refreshing") && status.mcp_state !== "unavailable"
    : Boolean(status?.agent_ready);
  const canChat = Boolean(status?.model.available);
  const readOnly = !status?.agent_mode || status.agent_mode === "read_only";

  const send = async (override?: string) => {
    const text = (override ?? question).trim();
    if (!text || loading) return;
    if (!canChat) {
      setError("Start Ollama and wait for the local model to become available before asking.");
      return;
    }
    setQuestion(""); setError(""); setLoginFailed(false); setLoading(true); setLastQuestion(text);
    setMessages((current) => [...current, { id: crypto.randomUUID(), role: "user", text }]);
    const started = performance.now();
    try {
      const answer = await client.chat(text, conversationId);
      setConversationId(answer.conversation_id);
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: "agent", answer, frontendMs: performance.now() - started }]);
      void refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "The agent request could not be completed.");
    } finally { setLoading(false); }
  };

  const decide = async (actionId: string, decision: "confirm" | "cancel") => {
    if (loading || decisions[actionId]) return;
    setDecisions((current) => ({ ...current, [actionId]: decision }));
    setError(""); setLoading(true);
    const started = performance.now();
    try {
      const answer = decision === "confirm" ? await client.confirmAction(actionId) : await client.cancelAction(actionId);
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: "agent", answer, frontendMs: performance.now() - started }]);
      void refresh();
    } catch (caught) {
      setDecisions((current) => { const next = { ...current }; delete next[actionId]; return next; });
      setError(caught instanceof ApiError ? caught.message : "The action could not be completed.");
    } finally { setLoading(false); }
  };

  const clear = () => { setMessages([]); setConversationId(null); setLastQuestion(""); setError(""); setDecisions({}); };
  const connected = connections.find((connection) => connection.status === "active" || connection.status === "expired");
  const needsReconnect = status?.salesforce_state === "error" || connected?.status === "expired";
  const connectLabel = oauthState ? "Waiting for Salesforce..." : needsReconnect ? "Reconnect Salesforce" : "Connect Salesforce";
  // Sign-in needs no token first, and can be restarted if the login window was closed.
  const connectDisabled = authMode === "salesforce" ? false : !token || Boolean(oauthState);
  const signedOut = authMode === "salesforce" && !token;
  const agentState = status?.agent_state ?? (status ? (status.agent_ready ? "ready" : "degraded") : null);
  const [liveTone, liveText]: [Tone, string] = loading
    ? ["warn", "Agent working"]
    : signedOut ? ["off", "Not signed in"]
    : !status ? ["off", "Waiting for backend"]
    : agentState === "ready" ? ["ok", "Agent online"]
    : agentState === "error" ? ["error", "Agent offline"]
    : ["warn", "Agent limited"];
  const capabilities = readOnly
    ? ["Schema", "Records", "Search", "Relationships", "Counts"]
    : ["Schema", "Records", "Search", "Relationships", "Create · Update · Delete with your confirmation"];

  return (
    <div className={dark ? "app dark" : "app"}>
      <div className="backdrop" aria-hidden="true" />
      <aside className="sidebar">
        <div className="brand">
          <Orb size="sm" state={loading ? "thinking" : status ? "idle" : "offline"} />
          <div><strong>Inspector AI</strong><span>Salesforce agent · local</span></div>
        </div>
        <button className="new-chat" onClick={clear}><Icon name="plus" size={15} />New conversation</button>
        <StatusPanel status={status} />
        <section className="panel connection-card"><h2><Icon name="link" size={14} />Connection</h2>
          {authMode === "extension"
            ? <p>This backend runs the Agent from the Orglyst extension: it makes the Salesforce requests in your browser, with your access there. Open the Orglyst popup on a Salesforce tab and use its Agent tab.</p>
            : connected
            ? <>
                <strong className="conn-user">{connected.username}</strong>
                <span className="conn-org">{connected.org_id}</span>
                {needsReconnect
                  ? <>
                      <p className="conn-warning" role="alert"><Icon name="alert" size={13} />{visibleText(connected.last_error ?? status?.limitations[0] ?? "Salesforce authorization expired.")}</p>
                      <button className="primary" onClick={() => void connect()} disabled={connectDisabled}>{connectLabel}</button>
                    </>
                  : <a href={connected.instance_url} target="_blank" rel="noreferrer">Open in Salesforce<Icon name="arrow" size={12} /></a>}
              </>
            : <><p>{authMode === "salesforce" ? "Log in with your own Salesforce account. The agent then works in your org, with your Salesforce permissions." : "Connect one Salesforce org through the backend OAuth flow."}</p>{authMode === "salesforce" && orgs.length > 1 && <><label htmlFor="org">Your Salesforce org</label><select id="org" value={orgKey} onChange={(e) => { setOrgKey(e.target.value); writeOrg(e.target.value); }}>{orgs.map((org) => <option key={org.key} value={org.key}>{org.label}</option>)}</select></>}<button className="primary" onClick={() => void connect()} disabled={connectDisabled}>{connectLabel}</button></>}
        </section>
        {authMode === "extension" ? null
          : authMode === "salesforce"
          ? <section className="panel access-card"><h2><Icon name="key" size={14} />Account</h2>
              {signedIn
                ? <><div className="access-authorized"><Dot active />Signed in with Salesforce</div><small>{connected?.username ?? "Your own Salesforce account, in your own org."}</small><button className="ghost" onClick={() => void signOut()}>Sign out</button></>
                : <small>Each person signs in with their own Salesforce account. Nothing to enter here.</small>}
            </section>
          : <section className="panel access-card"><h2><Icon name="key" size={14} />Local access</h2>
          {accessVerified ? <><div className="access-authorized"><Dot active />Local backend authorized</div><small>Development identity active for this page.</small><button className="ghost" onClick={() => setAccessVerified(false)}>Change token</button></> : <><label htmlFor="token">Development token</label><input id="token" type="password" autoComplete="off" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} placeholder="Backend development token" /><button className="primary" onClick={() => { const next = tokenInput.trim(); setAccessVerified(false); if (next === token) void refresh(); else setToken(next); }}>Apply</button><small>Copy AGENT_DEV_BEARER_TOKEN from agent-backend/.env. Held only in this page.</small></>}
        </section>}
        <p className="sidebar-foot"><Icon name="shield" size={13} />Salesforce stays the source of truth. Salesforce tokens never reach this page or the model.</p>
      </aside>
      <section className="workspace">
        <header className="topbar">
          <div className="identity">
            <Orb size="md" state={loading ? "thinking" : status ? "idle" : "offline"} />
            <div>
              <span className="eyebrow">{readOnly ? "LOCAL READ-ONLY DEMO" : "LOCAL DEMO · CHANGES NEED YOUR CONFIRMATION"}</span>
              <h1>Orglyst</h1>
              <p>Ask grounded questions about your Salesforce org.</p>
            </div>
          </div>
          <div className="header-actions">
            <span className={`live-pill tone-${liveTone}`}><Dot tone={liveTone} />{liveText}</span>
            <button className="icon-button" onClick={() => setDark((value) => !value)} aria-label="Toggle color theme" title={dark ? "Light theme" : "Dark theme"}><Icon name={dark ? "sun" : "moon"} size={16} /></button>
          </div>
        </header>
        <section className="chat-shell">
          <div className="conversation" aria-live="polite">
            {!canAskOrg && token && !status && <div className="setup-required" role="status"><Icon name="retry" size={16} /><strong>Waiting for the local backend</strong><p>Salesforce, MCP and model status appear here once the backend answers. Nothing needs reconnecting until then.</p></div>}
            {!canAskOrg && (!token || status) && (
              <div className="setup-required" role="status">
                <Icon name={needsReconnect ? "alert" : canChat ? "sparkles" : "link"} size={16} />
                <strong>{needsReconnect ? "Salesforce needs to be reconnected" : canChat ? "General chat is ready" : (status?.salesforce_connected ? "Agent setup is incomplete" : "Connect Salesforce to enable questions")}</strong>
                <p>{needsReconnect
                  ? `${status?.limitations[0] ?? "Salesforce authorization expired."}${canChat ? " General questions still work meanwhile." : ""}`
                  : canChat ? "Qwen can answer general questions now. Connect Salesforce to ask questions about your org." : (status?.salesforce_connected ? (status.limitations[0] ?? "The model or read-only MCP tools are not ready.") : "Authorize one Salesforce org. The agent cannot retrieve evidence or answer org questions before that connection exists.")}</p>
                {(needsReconnect || !status?.salesforce_connected) && <button className="primary" onClick={() => void connect()} disabled={connectDisabled}>{connectLabel}</button>}
              </div>
            )}
            {messages.length === 0 && (
              <div className="welcome">
                <Orb size="lg" state={status ? "idle" : "offline"} />
                <h2>What would you like to inspect?</h2>
                <p>{readOnly ? "The agent selects authorized read-only tools and cites retrieved evidence." : "The agent reads with authorized tools, cites retrieved evidence, and previews every change for your confirmation."}</p>
                <div className="capabilities" aria-label="Agent capabilities">{capabilities.map((item) => <span key={item}>{item}</span>)}</div>
                <div className="suggestions">{STARTER_QUESTIONS.map(([icon, prompt]) => <button key={prompt} onClick={() => void send(prompt)} disabled={!canAskOrg}><span className="suggestion-icon"><Icon name={icon} size={16} /></span><span className="suggestion-text">{prompt}</span><span className="suggestion-go"><Icon name="arrow" size={14} /></span></button>)}</div>
              </div>
            )}
            {messages.map((item, index) => item.role === "user"
              ? <article className="message user-message" key={item.id}><span className="sr-only">You</span><p>{item.text}</p></article>
              : <AnswerCard key={item.id} item={item} decided={item.answer.pending_action ? decisions[item.answer.pending_action.action_id] : undefined} busy={loading} onDecide={(id, decision) => void decide(id, decision)} onRetry={() => void send(messages.slice(0, index).reverse().find((m) => m.role === "user")?.text ?? lastQuestion)} />)}
            {loading && (
              <article className="message agent-message loading">
                <Orb size="sm" state="thinking" />
                <div className="agent-content">
                  <div className="message-head"><span className="message-label">Agent</span></div>
                  <p className="thinking"><span>Analyzing your request...</span></p>
                  <ol className="thinking-steps" aria-hidden="true">
                    <li>Understanding your request</li>
                    <li>Choosing the right capability</li>
                    <li>Preparing a grounded answer</li>
                  </ol>
                </div>
              </article>
            )}
            {error && <div className="error-banner" role="alert"><Icon name="alert" size={16} /><strong>{loginFailed ? "Salesforce login did not complete" : "Request failed"}</strong><span>{error}</span>{loginFailed ? <button className="ghost small" onClick={() => void connect()} disabled={connectDisabled}>{connectLabel}</button> : lastQuestion && <button className="ghost small" onClick={() => void send(lastQuestion)} disabled={loading}>Retry</button>}</div>}
            <div ref={endRef} />
          </div>
          <div className="composer">
            <div className="composer-box">
              <textarea aria-label="Ask your Salesforce question" value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} rows={2} placeholder={canAskOrg ? "Ask anything about your Salesforce org..." : (canChat ? "Ask a general question, or connect Salesforce for org answers..." : status ? "Start Ollama to enable the Agent..." : signedOut ? "Connect Salesforce to sign in and start..." : "Waiting for the local backend...")} disabled={loading || !canChat} />
              <button className="send-button" onClick={() => void send()} disabled={loading || !question.trim() || !canChat} aria-label="Send"><Icon name="send" size={17} /></button>
            </div>
            <div className="composer-hint"><span>{canChat ? "Enter to send · Shift+Enter for a new line" : status ? "Local model is required" : "Backend status not received yet"}</span><span className="composer-trust"><Icon name="shield" size={12} />{readOnly ? "Salesforce answers cite evidence" : "Changes wait for your confirmation"}</span></div>
          </div>
        </section>
      </section>
    </div>
  );
}
