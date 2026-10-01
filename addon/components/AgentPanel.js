/* global React */
/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON (login_nonce, conversation_id...). */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Agent: ask, explain, and act, right in the popup.
 *
 * Questions an intelligence feature or Monitor answers with evidence are
 * offered there first (deterministic routing). Everything else goes to the
 * Orglyst Agent: in this popup after "Sign in with
 * Salesforce" (the backend's own OAuth, in its own window), or in the Agent
 * app. The Agent shows any change and waits for confirmation. This browser's
 * Salesforce session is never sent to it; the popup holds only a backend
 * session for this tab.
 */
import {routeQuestion, agentLink, describeContext, contextSubjects, RESULT_GROUPS, extensionLink} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {AgentClient, AgentConnectionError, BACKEND_URL_KEY, backendBaseUrl, markdownBlocks, waitForSignIn} from "../shared/agent-client.js";
import {sessionState} from "./popup-services.js";
import {Icon, AgentOrb} from "./PopupIcons.js";

const h = React.createElement;
const HISTORY_LIMIT = 30;

/** Suggested questions for the page that is open. */
export function suggestions(context) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  switch (context?.kind) {
    case PAGE_KINDS.RECORD:
    case PAGE_KINDS.OBJECT:
      return objectApiName ? [`What fields does ${objectApiName} have?`, `Who can edit ${objectApiName}?`,
        "Tell me everything about this object.", "What changed recently?"] : ["What changed recently?", "What needs attention?"];
    case PAGE_KINDS.FIELD:
      return qualifiedField ? [`Where is ${qualifiedField} used?`, "Is this field unused?", `Who can edit ${qualifiedField}?`] : [];
    case PAGE_KINDS.FLOW:
      return ["Explain this flow.", "Show recent Flow changes.", "What needs attention?"];
    case PAGE_KINDS.USER:
      return ["Why does this user have access?", "Any high-impact permission changes?"];
    default:
      return ["What changed today?", "Who has Modify All Data?", "Show me unused fields.", "Create an Account named Acme."];
  }
}

/** The question as sent to the Agent: with the page named, when the user allows it (names only, never a session). */
export function withContext(question, context, include) {
  const text = String(question || "").trim();
  const label = describeContext(context);
  if (!text || !include || !label) return text;
  const id = context.recordId || context.userId || context.flowDefinitionId || context.flowVersionId || context.permissionSetId || context.profileId;
  return `${text}\n\n(Context: I am looking at the ${label}${id ? ` ${id}` : ""} in Salesforce.)`;
}

function Markdown({text}) {
  const parts = items => items.map((part, index) => (part.strong ? h("strong", {key: index}, part.strong) : part.text));
  return h("div", {className: "sfi-md"}, markdownBlocks(text).map((block, index) => (block.type === "list"
    ? h("ul", {key: index}, block.items.map((item, itemIndex) => h("li", {key: itemIndex}, ...parts(item))))
    : h("p", {key: index}, ...parts(block.parts)))));
}

export default class AgentPanel extends React.PureComponent {
  constructor(props) {
    super(props);
    const chat = sessionState.get("agentChat", {conversationId: null, messages: []});
    this.state = {
      draft: sessionState.get("agentDraft", ""),
      includeContext: true,
      phase: sessionState.get("agentSession", null)?.token ? "ready" : "idle",
      messages: Array.isArray(chat.messages) ? chat.messages : [],
      conversationId: chat.conversationId || null,
      orgs: [],
      org: "",
      busy: false,
      error: null
    };
    this.input = null;
    this.mounted = false;
    this.signIn = null;
  }

  componentDidMount() {
    this.mounted = true;
    if (this.props.focusToken) this.input?.focus();
  }

  componentDidUpdate(prevProps) {
    if (prevProps.focusToken !== this.props.focusToken) this.input?.focus();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.signIn?.abort();
  }

  set(update) {
    if (this.mounted) this.setState(update);
  }

  client() {
    return new AgentClient({baseUrl: backendBaseUrl(localStorage.getItem(BACKEND_URL_KEY)), token: sessionState.get("agentSession", null)?.token || null});
  }

  setDraft(draft) {
    this.setState({draft});
    sessionState.set("agentDraft", draft);
  }

  remember(messages, conversationId) {
    const kept = messages.slice(-HISTORY_LIMIT);
    sessionState.set("agentChat", {conversationId, messages: kept});
    this.set({messages: kept, conversationId});
  }

  failed(error) {
    if (error instanceof AgentConnectionError && error.kind === "signed_out") {
      sessionState.set("agentSession", null);
      this.set({phase: "signed-out", busy: false, error: null});
      return;
    }
    this.set({phase: error?.kind === "unreachable" ? "unreachable" : this.state.phase, busy: false, error});
  }

  /** Learns how the backend signs people in, the first time chat is used. */
  async connect() {
    this.set({busy: true, error: null});
    try {
      const mode = await this.client().authMode();
      if (mode?.auth_mode === "salesforce") {
        const orgs = Array.isArray(mode.orgs) ? mode.orgs : [];
        this.set({phase: "signed-out", orgs, org: orgs[0]?.key || "", busy: false});
      } else if (mode?.auth_mode === "disabled") {
        this.set({phase: "ready", busy: false});
      } else {
        this.set({phase: "unsupported", busy: false});
      }
    } catch (error) {
      this.failed(error);
    }
  }

  /** Sign in with Salesforce in its own window, then collect the backend session. */
  async startSignIn() {
    this.signIn?.abort();
    this.signIn = new AbortController();
    this.set({busy: true, error: null, phase: "signing-in"});
    // Opened on the click itself so popup blockers allow it; pointed at Salesforce once the backend answers.
    const popup = window.open("about:blank", "sfiai-agent-sign-in", "width=520,height=720");
    try {
      const client = this.client();
      const started = await client.startSignIn(this.state.org || null);
      if (popup) popup.location.href = started.authorization_url;
      else window.open(started.authorization_url, "sfiai-agent-sign-in", "width=520,height=720");
      const result = await waitForSignIn(client, {state: started.state, loginNonce: started.login_nonce}, {signal: this.signIn.signal});
      sessionState.set("agentSession", {token: result.session_token, expiresAt: result.expires_at, username: result.username});
      try {
        popup?.close();
      } catch {
        // The window may already be closed.
      }
      this.set({phase: "ready", busy: false});
      if (this.state.draft.trim()) this.send();
    } catch (error) {
      try {
        popup?.close();
      } catch {
        // Already closed.
      }
      this.set({phase: "signed-out"});
      this.failed(error);
    }
  }

  async send() {
    const context = detectPageContext(this.props.contextUrl || "");
    const question = withContext(this.state.draft, context, this.state.includeContext);
    if (!question) return;
    if (this.state.phase !== "ready") {
      if (this.state.phase === "idle" || this.state.phase === "unreachable") await this.connect();
      return;
    }
    const messages = [...this.state.messages, {role: "user", text: this.state.draft.trim()}];
    this.remember(messages, this.state.conversationId);
    this.setDraft("");
    this.set({busy: true, error: null});
    try {
      const answer = await this.client().chat(question, this.state.conversationId);
      this.remember([...messages, {role: "agent", answer: compact(answer)}], answer?.conversation_id || this.state.conversationId);
      this.set({busy: false});
    } catch (error) {
      this.failed(error);
    }
  }

  async decide(index, confirmed) {
    const message = this.state.messages[index];
    const action = message?.answer?.pending_action;
    if (!action) return;
    this.set({busy: true, error: null});
    try {
      const client = this.client();
      const result = confirmed ? await client.confirm(action.action_id) : await client.cancel(action.action_id);
      const messages = this.state.messages.map((item, position) => (position === index
        ? {...item, answer: {...item.answer, pending_action: null, decided: confirmed ? "confirmed" : "cancelled"}} : item));
      this.remember([...messages, {role: "agent", answer: compact(result)}], this.state.conversationId);
      this.set({busy: false});
    } catch (error) {
      this.failed(error);
    }
  }

  async signOut() {
    try {
      await this.client().signOut();
    } catch {
      // Signing out locally is enough when the backend is gone.
    }
    sessionState.set("agentSession", null);
    sessionState.set("agentChat", null);
    this.set({phase: "signed-out", messages: [], conversationId: null});
  }

  onKeyDown = event => {
    // Typing here must never trigger the popup's single-key shortcuts.
    event.stopPropagation();
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      this.send();
    }
  };

  renderAnswer(answer, index) {
    const evidence = answer.evidence || [];
    return h("div", {className: `sfi-answer sfi-answer--${answer.status || "complete"}`},
      h(Markdown, {text: answer.answer}),
      evidence.length ? h("details", {className: "sfi-answer__evidence"},
        h("summary", null, `Evidence: ${evidence.length} source${evidence.length === 1 ? "" : "s"}`),
        h("ul", null, evidence.slice(0, 8).map(item => h("li", {key: item.evidence_id}, item.claim || item.source_identifier,
          h("small", null, ` · ${item.provenance || item.source_type}`))))) : null,
      (answer.limitations || []).length ? h("p", {className: "sfi-answer__limits"}, answer.limitations.slice(0, 2).join(" ")) : null,
      answer.pending_action ? h("div", {className: "sfi-confirm", role: "alertdialog", "aria-label": "Confirm the Agent's change"},
        h("p", null, h("strong", null, answer.pending_action.action), ` · ${answer.pending_action.target}`),
        h("ul", {className: "sfi-confirm__changes"}, (answer.pending_action.changes || []).map(change => h("li", {key: change}, change))),
        (answer.pending_action.warnings || []).length ? h("p", {className: "sfi-evidence"}, answer.pending_action.warnings.join(" ")) : null,
        h("div", {className: "sfi-actions"},
          h("button", {type: "button", className: "sfi-action sfi-action--primary", disabled: this.state.busy, onClick: () => this.decide(index, true)},
            answer.pending_action.confirm_label || "Confirm"),
          h("button", {type: "button", className: "sfi-action", disabled: this.state.busy, onClick: () => this.decide(index, false)}, "Cancel")))
      : null,
      answer.decided ? h("p", {className: "sfi-evidence"}, answer.decided === "confirmed" ? "You confirmed this change." : "You cancelled this change.")
      : null);
  }

  renderStatus() {
    const {phase, error, orgs, org, busy} = this.state;
    const origin = typeof location !== "undefined" ? location.origin : "";
    if (phase === "unreachable") {
      return h("div", {className: "sfi-unavailable sfi-agent__setup", role: "alert"},
        h("strong", null, "The Agent backend did not answer this extension."),
        h("p", null, "Start the backend, and allow this extension in agent-backend/.env:"),
        h("code", null, `AGENT_EXTENSION_ORIGINS=${origin}`),
        h("p", null, "Then restart the backend and press Send again."));
    }
    if (phase === "signed-out" || phase === "signing-in") {
      return h("div", {className: "sfi-agent__signin"},
        h("p", null, phase === "signing-in" ? "Finish signing in to Salesforce in the window that opened…"
        : "Sign in with Salesforce to chat here. The Agent uses its own sign-in, never this browser's Salesforce session."),
        orgs.length > 1 ? h("select", {"aria-label": "Your org", value: org, onChange: event => this.set({org: event.target.value})},
          orgs.map(item => h("option", {key: item.key, value: item.key}, item.label || item.key))) : null,
        h("button", {type: "button", className: "sfi-action sfi-action--primary", disabled: busy, onClick: () => this.startSignIn()},
          phase === "signing-in" ? "Waiting for sign-in…" : "Sign in with Salesforce"),
        error ? h("p", {className: "sfi-unavailable", role: "alert"}, error.message) : null);
    }
    if (phase === "unsupported") {
      return h("p", {className: "sfi-unavailable"}, "This backend uses a development token, which the popup does not hold. Use the Agent app.");
    }
    return error ? h("p", {className: "sfi-unavailable", role: "alert"}, error.message) : null;
  }

  render() {
    const {sfHost, contextUrl, agentUrl, linkTarget} = this.props;
    const {draft, includeContext, phase, messages, busy} = this.state;
    const context = detectPageContext(contextUrl || "");
    const label = describeContext(context);
    const routes = draft.trim() ? routeQuestion(draft, {context, host: sfHost, agentUrl}).filter(route => route.group !== RESULT_GROUPS.AGENT) : [];
    const question = withContext(draft, context, includeContext);
    const username = sessionState.get("agentSession", null)?.username;
    return h("div", {className: "sfi-agent"},
      h("div", {className: "sfi-agent__hero"},
        h(AgentOrb, {size: "lg"}),
        h("div", null, h("strong", null, "Ask, explain, and act"),
          h("span", null, phase === "ready" ? `Connected${username ? ` as ${username}` : ""}. Answers cite their evidence.`
          : "General and Salesforce questions, analysis and changes, with evidence."))),
      messages.length ? h("ol", {className: "sfi-chat", "aria-label": "Conversation", "aria-live": "polite"}, messages.map((message, index) => h("li", {key: index,
        className: `sfi-chat__item sfi-chat__item--${message.role}`},
      message.role === "user" ? h("p", null, message.text) : this.renderAnswer(message.answer || {}, index)))) : null,
      busy && phase === "ready" ? h("p", {className: "sfi-loading", role: "status"}, "The Agent is working…") : null,
      this.renderStatus(),
      h("div", {className: "sfi-agent__box"},
        h("textarea", {ref: element => { this.input = element; },
          className: "sfi-agent__input",
          rows: 3,
          value: draft,
          placeholder: "Ask anything: Why can't John edit Account?",
          "aria-label": "Ask the Agent",
          onChange: event => this.setDraft(event.target.value),
          onKeyDown: this.onKeyDown}),
        label ? h("label", {className: "sfi-agent__context"},
          h("input", {type: "checkbox", checked: includeContext, onChange: event => this.setState({includeContext: event.target.checked})}),
          h("span", null, "Include this page: ", h("strong", null, label))) : null,
        h("div", {className: "sfi-agent__buttons"},
          h("button", {type: "button", className: "sfi-agent__send", disabled: busy || !question, onClick: () => this.send()},
            h(Icon, {name: "sparkles", size: 14}), phase === "ready" ? "Send" : "Chat here"),
          h("a", {className: `sfi-agent__ask${question ? "" : " is-disabled"}`,
            href: question ? agentLink(question, agentUrl) : undefined,
            "aria-disabled": question ? "false" : "true",
            target: "_blank",
            rel: "noopener",
            onClick: event => { if (!question) event.preventDefault(); }},
          "Agent app", h(Icon, {name: "external", size: 11})))),
      routes.length ? h("section", {className: "sfi-section", "aria-label": "Answered with evidence"},
        h("h3", {className: "sfi-section__title"}, "Answered here, with evidence"),
        h("ul", {className: "sfi-routes"}, routes.map(route => h("li", {key: route.key},
          route.action
            ? h("button", {type: "button", onClick: () => this.props.onAction(route.action)},
              h("strong", null, route.label), h("span", null, route.detail))
            : h("a", {href: route.href, target: linkTarget}, h("strong", null, route.label), h("span", null, route.detail)))))) : null,
      !messages.length ? h("section", {className: "sfi-section", "aria-label": "Suggestions"},
        h("h3", {className: "sfi-section__title"}, "Try"),
        h("div", {className: "sfi-actions"}, suggestions(context).map(text => h("button", {key: text,
          type: "button",
          className: "sfi-action",
          onClick: () => { this.setDraft(text); this.input?.focus(); }}, text)))) : null,
      h("p", {className: "sfi-note"}, "The Agent signs in to Salesforce itself and shows any change before making it; this browser's Salesforce session "
        + "is never shared. ",
      phase === "ready" ? h("button", {type: "button", className: "sfi-open", onClick: () => this.signOut()}, "Sign out") : null,
      phase === "ready" ? " · " : null,
      h("a", {href: extensionLink("options", {selectedTab: "agent"}, sfHost), target: linkTarget}, "Agent settings")));
  }
}

/** What the popup keeps of an answer (bounded; no raw tool payloads). */
function compact(answer) {
  return {
    status: answer?.status || "complete",
    answer: String(answer?.answer || ""),
    evidence: (answer?.evidence || []).slice(0, 8).map(item => ({evidence_id: item.evidence_id,
      claim: item.claim,
      source_identifier: item.source_identifier,
      source_type: item.source_type,
      provenance: item.provenance})),
    limitations: (answer?.limitations || []).slice(0, 3),
    pending_action: answer?.pending_action || null
  };
}
