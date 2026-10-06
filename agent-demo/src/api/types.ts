export type AgentState =
  | "complete"
  | "partial"
  | "clarification"
  | "unavailable"
  | "confirmation_required"
  | "cancelled";

export interface ModelStatus {
  reachable: boolean;
  available: boolean;
  loaded: boolean;
  model: string | null;
  tool_calling: "unavailable" | "unsupported" | "advertised" | "passed" | "failed";
}

export type SalesforceState = "connected" | "disconnected" | "refreshing" | "error";
export type McpState = "connected" | "connecting" | "reconnecting" | "unavailable";
export type OllamaState = "connected" | "disconnected";
export type AgentHealth = "ready" | "degraded" | "error";

export interface AgentStatus {
  mode: string;
  provider: string;
  agent_ready: boolean;
  salesforce_connected: boolean;
  mcp_connected: boolean;
  // Component states; optional so an older backend still renders.
  salesforce_state?: SalesforceState;
  mcp_state?: McpState;
  ollama_state?: OllamaState;
  agent_state?: AgentHealth;
  mcp_failure?: string | null;
  mcp_platform_state?: McpState | "not_configured";
  mcp_servers?: Array<{ server: string; role: "data" | "platform" | "metadata" | "api_context"; state: string; discovered: number; allowed: number; failure: string | null }>;
  agent_mode?: string;
  mcp_server: string;
  discovered_count: number;
  allowed_count: number;
  blocked_count: number;
  model: ModelStatus;
  exposed_tools: string[];
  limitations: string[];
}

export interface Evidence {
  evidence_id: string;
  source_type: string;
  source_identifier: string;
  claim: string | null;
  grounding: "confirmed" | "inferred" | "unknown";
  completeness: "complete" | "partial" | "unavailable" | "unknown";
  provenance: string;
  limitations: string[];
  structured_data: Record<string, unknown>;
}

export interface ToolTrace {
  tool: string;
  mcp_server: string | null;
  mcp_tool: string | null;
  duration_ms: number;
  status: string;
  evidence_ids: string[];
}

export interface AgentTiming {
  backend_ms: number;
  router_ms?: number;
  model_ms: number;
  tool_ms: number;
  mcp_ms: number;
}

export interface AgentAnswer {
  status: AgentState;
  answer: string;
  confirmed: Array<{ text: string; evidence_ids: string[]; grounding: "confirmed" }>;
  inferred: Array<{ text: string; evidence_ids: string[]; grounding: "inferred" }>;
  evidence: Evidence[];
  tool_history: ToolTrace[];
  limitations: string[];
  conversation_id: string | null;
  model: ModelStatus;
  timing: AgentTiming;
  intent?: string | null;
  workflow?: string | null;
  failure?: string | null;
  pending_action?: PendingAction | null;
}

export interface PendingAction {
  action_id: string;
  action: string;
  target: string;
  changes: string[];
  risk: "ANALYSIS" | "READ" | "WRITE" | "DESTRUCTIVE" | "ADMIN" | string;
  impact: string;
  warnings: string[];
  confirm_label: string;
  expires_in_seconds: number;
}

export interface ConnectionView {
  connection_id: string;
  org_id: string;
  username: string;
  instance_url: string;
  status: string;
  updated_at?: string;
  // Why the connection stopped working (fixed wording from the backend).
  last_error?: string | null;
}

export interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

// How people get into the backend. "salesforce": each person signs in with
// their own Salesforce account and works in their own org. "extension": the
// Orglyst extension popup is the Agent's only client; it makes the Salesforce
// requests itself, with the browser's access, so this app has nothing to sign in to.
export type AuthMode = "disabled" | "development" | "salesforce" | "extension";

// An org people can sign in to (each org has its own login app on the backend).
export interface OrgChoice {
  key: string;
  label: string;
}

export interface SignInStart {
  authorization_url: string;
  state: string;
  // Held only by this page: it collects the sign-in's result (never in a URL).
  login_nonce: string;
  expires_at: string;
}

export interface SignInResult {
  status: "pending" | "signed_in";
  // A backend session, not a Salesforce token.
  session_token: string | null;
  expires_at: string | null;
  username: string | null;
}
