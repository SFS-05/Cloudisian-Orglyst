/* global React */
/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON (login_nonce, conversation_id...). */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Agent: ask, explain, and act, right in the popup.
 *
 * Questions an intelligence feature or Monitor answers with evidence are
 * offered there first (deterministic routing). Everything else goes to the
 * Orglyst Agent, in this popup or in the Agent app. The Agent shows any
 * change and waits for confirmation.
 *
 * How the Agent reaches Salesforce depends on the backend:
 * - Extension mode (AGENT_AUTH_MODE=extension): no sign-in and no login app. The
 *   popup opens a backend session for the org this tab is logged in to, and when
 *   a question needs Salesforce the backend asks for the REST requests to make;
 *   the popup makes them here with this browser's session (checked against
 *   browser-relay.js's allowlist) and sends back only Salesforce's answers.
 * - Sign in with Salesforce: the Agent's own OAuth starts in a minimized window
 *   on the org's My Domain, where this browser is already logged in, so
 *   Salesforce finishes it without a password; the window only comes forward
 *   when Salesforce needs the user (a first "Allow", or a login).
 * Either way this browser's Salesforce session is never sent to the Agent; the
 * popup holds only a backend session for this tab.
 */
import {routeQuestion, agentLink, describeContext, contextSubjects, RESULT_GROUPS, extensionLink} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {AgentClient, AgentConnectionError, BACKEND_URL_KEY, backendBaseUrl, followBrowserCalls, markdownBlocks, waitForSignIn} from "../shared/agent-client.js";
import {identityFrom, runBrowserCalls} from "../shared/browser-relay.js";
import {sfConn} from "../inspector.js";
import {sessionState} from "./popup-services.js";
import {Icon, AgentOrb} from "./PopupIcons.js";

const h = React.createElement;
const HISTORY_LIMIT = 30;
// How long a sign-in may run unseen before its window is shown (Salesforce needs the user).
const SHOW_SIGN_IN_AFTER_MS = 6000;
const AUTO_SIGN_IN_KEY = "agentAutoSignIn";
const EXTENSION_MODE = "extension";
// The backend's own confirmation words (assistant._CONFIRM): a typed "yes" confirms a pending change.
const CONFIRM_WORDS = /^\s*(yes|y|confirm(ed)?|go ahead|do it|proceed|ok(ay)?|sure|approved?|yes,?\s+(please|do it|confirm|delete it|create it|update it))\s*[.!]*\s*$/i;

/** One Salesforce request, made with this browser's session (as every extension feature does). */
async function callSalesforce({method, path, body}) {
  const xhr = await sfConn.rest(path, {method, body, useCache: false, logErrors: false, forbiddenBanner: false}, true);
  return {status: xhr.status, body: xhr.response ?? null};
}

/** A message to the extension's background page; null when it is unavailable. */
function runtimeMessage(message) {
  const runtime = (globalThis.browser || globalThis.chrome)?.runtime;
  if (!runtime?.sendMessage) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      runtime.sendMessage(message, response => {
        void runtime.lastError;
        resolve(response ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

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
  const parts = items => items.map((part, index) => (part.strong ? h("strong", {key: index}, part.strong)
    : part.code ? h("code", {key: index, className: "sfi-md__code"}, part.code)
    : part.text));
  return h("div", {className: "sfi-md"}, markdownBlocks(text).map((block, index) => (block.type === "list"
    ? h("ul", {key: index}, block.items.map((item, itemIndex) => h("li", {key: itemIndex}, ...parts(item))))
    : h("p", {key: index}, ...parts(block.parts)))));
}

export default class AgentPanel extends React.PureComponent {
  constructor(props) {
    super(props);
    // Cleared to null by Sign out: start an empty conversation.
    const chat = sessionState.get("agentChat", null) || {conversationId: null, messages: []};
    const session = sessionState.get("agentSession", null);
    this.state = {
      draft: sessionState.get("agentDraft", ""),
      includeContext: true,
      phase: session?.token ? "ready" : "idle",
      authMode: session?.mode || null,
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
    // Ready before the first question: sign in quietly when the backend is there.
    if (this.state.phase === "idle" && this.props.isPopupExpanded !== false) this.connect({quiet: true, auto: true});
  }

  componentDidUpdate(prevProps) {
    if (prevProps.focusToken !== this.props.focusToken) this.input?.focus();
    // The popup frame loads hidden on every Salesforce page; sign in only once it is opened.
    if (!prevProps.isPopupExpanded && this.props.isPopupExpanded && this.state.phase === "idle") {
      this.connect({quiet: true, auto: true});
    }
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
    // The Agent's Salesforce grant predates API access: sign in again once, automatically.
    if (error?.code === "salesforce_api_scope_required" && !this.renewed) {
      this.renewed = true;
      sessionState.set("agentSession", null);
      this.set({phase: "signed-out", busy: false, error: null});
      this.startSignIn({auto: true});
      return;
    }
    this.set({phase: error?.kind === "unreachable" ? "unreachable" : this.state.phase, busy: false, error});
  }

  /**
   * Learns how the backend signs people in. With auto, a Salesforce sign-in starts at once
   * (unless the user signed out in this tab); quiet keeps a missing backend from showing
   * setup help until the user actually asks something.
   */
  async connect({quiet = false, auto = false} = {}) {
    this.set({busy: true, error: null});
    try {
      const mode = await this.client().authMode();
      if (mode?.auth_mode === EXTENSION_MODE) {
        // Nothing to sign in to: the session is for this tab's own org.
        this.set({authMode: EXTENSION_MODE});
        if (auto && sessionState.get(AUTO_SIGN_IN_KEY, true) !== false) await this.openExtensionSession();
        else this.set({phase: "signed-out", busy: false});
      } else if (mode?.auth_mode === "salesforce") {
        const orgs = Array.isArray(mode.orgs) ? mode.orgs : [];
        this.set({phase: "signed-out", orgs, org: orgs[0]?.key || "", busy: false});
        if (auto && sessionState.get(AUTO_SIGN_IN_KEY, true) !== false) await this.startSignIn({auto: true});
      } else if (mode?.auth_mode === "disabled") {
        this.set({phase: "ready", busy: false});
      } else {
        this.set({phase: "unsupported", busy: false});
      }
    } catch (error) {
      if (quiet && error instanceof AgentConnectionError && error.kind === "unreachable") {
        this.set({phase: "idle", busy: false});
        return;
      }
      this.failed(error);
    }
  }

  /**
   * Extension mode: a backend session for the org and user this tab is logged in to, from
   * Salesforce's userinfo (names and Ids only). No window, no password, no login app.
   */
  async openExtensionSession() {
    this.set({busy: true, error: null, phase: "signing-in", authMode: EXTENSION_MODE});
    try {
      const host = sfConn.instanceHostname;
      const info = host ? await sfConn.rest("/services/oauth2/userinfo", {logErrors: false, forbiddenBanner: false}) : null;
      const identity = identityFrom(info, host);
      if (!identity) {
        throw new AgentConnectionError("rejected", "This tab did not say which Salesforce org it is logged in to. Reload the Salesforce tab and try again.");
      }
      const result = await this.client().openExtensionSession(identity);
      sessionState.set("agentSession", {token: result.session_token, expiresAt: result.expires_at, username: result.username, mode: EXTENSION_MODE, host});
      sessionState.set(AUTO_SIGN_IN_KEY, true);
      // A new session is a new identity on the backend: the conversation starts over there
      // (the messages stay on screen).
      this.remember(this.state.messages, null);
      this.set({phase: "ready", busy: false});
      return true;
    } catch (error) {
      this.set({phase: "signed-out"});
      this.failed(error);
      return false;
    }
  }

  /** Extension mode: the session must be for the org this tab is on now (the tab may have moved). */
  sessionForThisOrg() {
    const session = sessionState.get("agentSession", null);
    return session?.mode !== EXTENSION_MODE || session.host === sfConn.instanceHostname;
  }

  /**
   * The answer to a chat, confirm or cancel request. In extension mode the backend may first ask
   * for Salesforce requests: they run here, and changes only when the user confirmed one.
   */
  complete(client, response, {allowWrites = false} = {}) {
    return followBrowserCalls(client, response, {
      run: batch => runBrowserCalls(batch, {execute: callSalesforce, allowWrites, hostname: sfConn.instanceHostname})
    });
  }

  /** The org's My Domain this popup is on: Salesforce recognizes the browser's login there. */
  loginHost() {
    const host = String(this.props.sfHost || "").toLowerCase();
    return /\.my\.salesforce\.(?:com|mil)$/.test(host) ? host : null;
  }

  /**
   * Sign in with Salesforce, then collect the backend session.
   *
   * auto: in a minimized window the background page opens (no click needed, so no popup
   * blocker); it is shown only if Salesforce has not finished after a few seconds, which
   * means it needs the user. Otherwise (the button): in a window opened on the click.
   */
  async startSignIn({auto = false} = {}) {
    this.signIn?.abort();
    const signIn = new AbortController();
    this.signIn = signIn;
    this.set({busy: true, error: null, phase: "signing-in", needsUser: false});
    // The button opens its window on the click itself, so popup blockers allow it.
    const popup = auto ? null : window.open("about:blank", "sfiai-agent-sign-in", "width=520,height=720");
    let windowId = null;
    let showTimer = null;
    const closeWindow = () => {
      clearTimeout(showTimer);
      if (windowId != null) runtimeMessage({message: "agentSignInClose", windowId});
      try {
        popup?.close();
      } catch {
        // The window may already be closed.
      }
    };
    try {
      const client = this.client();
      // Automatic: on this org's My Domain, where the browser is logged in (the backend matches its app).
      // The button: the chosen org's usual login page, so any account can be used (another org's user, too).
      const started = auto ? await client.startSignIn(null, this.loginHost())
        : await client.startSignIn(this.state.org || null);
      if (auto) {
        windowId = await runtimeMessage({message: "agentSignIn", url: started.authorization_url});
        if (windowId == null) throw new AgentConnectionError("rejected", "The sign-in window could not be opened. Use Sign in with Salesforce.");
        showTimer = setTimeout(() => {
          runtimeMessage({message: "agentSignInShow", windowId});
          this.set({needsUser: true});
        }, SHOW_SIGN_IN_AFTER_MS);
      } else if (popup) {
        popup.location.href = started.authorization_url;
      } else {
        window.open(started.authorization_url, "sfiai-agent-sign-in", "width=520,height=720");
      }
      const result = await waitForSignIn(client, {state: started.state, loginNonce: started.login_nonce}, {signal: signIn.signal});
      sessionState.set("agentSession", {token: result.session_token, expiresAt: result.expires_at, username: result.username});
      sessionState.set(AUTO_SIGN_IN_KEY, true);
      closeWindow();
      this.set({phase: "ready", busy: false, needsUser: false});
      if (this.state.draft.trim()) this.send();
    } catch (error) {
      closeWindow();
      if (signIn.signal.aborted) return;
      // An automatic attempt that failed (e.g. another org's login) is not retried by itself in this tab:
      // the button, with a free choice of account, takes over.
      if (auto) sessionState.set(AUTO_SIGN_IN_KEY, false);
      this.set({phase: "signed-out", needsUser: false});
      this.failed(error);
    }
  }

  async send() {
    const context = detectPageContext(this.props.contextUrl || "");
    const question = withContext(this.state.draft, context, this.state.includeContext);
    if (!question) return;
    const extension = this.state.authMode === EXTENSION_MODE;
    if (this.state.phase === "ready" && extension && !this.sessionForThisOrg()) {
      // This tab is on another org now: a session for it first.
      if (!(await this.openExtensionSession())) return;
    }
    if (this.state.phase !== "ready") {
      if (this.state.phase === "idle" || this.state.phase === "unreachable") await this.connect({auto: true});
      else if (this.state.phase === "signed-out") await (extension ? this.openExtensionSession() : this.startSignIn({auto: true}));
      // Ready now (extension mode connects at once): ask; otherwise the sign-in sends it when done.
      if (this.state.phase !== "ready" || this.state.authMode !== EXTENSION_MODE) return;
    }
    // A typed "yes" to the change on screen confirms it, so it may change data (as the button does).
    const pending = [...this.state.messages].reverse().find(message => message.role === "agent")?.answer?.pending_action;
    const allowWrites = Boolean(pending) && CONFIRM_WORDS.test(this.state.draft);
    const messages = [...this.state.messages, {role: "user", text: this.state.draft.trim()}];
    this.remember(messages, this.state.conversationId);
    this.setDraft("");
    this.set({busy: true, error: null});
    try {
      const answer = await this.ask(question, allowWrites);
      if (!answer) return;
      this.remember([...messages, {role: "agent", answer: compact(answer)}], answer?.conversation_id || this.state.conversationId);
      this.set({busy: false});
    } catch (error) {
      this.failed(error);
    }
  }

  /**
   * One question to the Agent. In extension mode a session the backend no longer knows (it
   * restarted, or the session expired) is reopened and the same question asked again, once,
   * so the user never has to ask twice. Null: reopening failed and was already reported.
   */
  async ask(question, allowWrites) {
    try {
      const client = this.client();
      return await this.complete(client, await client.chat(question, this.state.conversationId), {allowWrites});
    } catch (error) {
      const ended = error instanceof AgentConnectionError && error.kind === "signed_out";
      if (!ended || this.state.authMode !== EXTENSION_MODE) throw error;
      if (!(await this.openExtensionSession())) return null;
      this.set({busy: true});
      const client = this.client();
      return this.complete(client, await client.chat(question, null), {allowWrites});
    }
  }

  async decide(index, confirmed) {
    const message = this.state.messages[index];
    const action = message?.answer?.pending_action;
    if (!action) return;
    this.set({busy: true, error: null});
    try {
      const client = this.client();
      // Only the user's confirmation lets the Agent's Salesforce requests change data.
      const result = await this.complete(client,
        confirmed ? await client.confirm(action.action_id) : await client.cancel(action.action_id), {allowWrites: confirmed});
      const messages = this.state.messages.map((item, position) => (position === index
        ? {...item, answer: {...item.answer, pending_action: null, decided: confirmed ? "confirmed" : "cancelled"}} : item));
      this.remember([...messages, {role: "agent", answer: compact(result)}], this.state.conversationId);
      this.set({busy: false});
    } catch (error) {
      this.failed(error);
    }
  }

  async signOut() {
    // Local first, so closing the popup right away still leaves this tab signed out;
    // the client keeps the session it needs to tell the backend.
    const client = this.client();
    const extension = sessionState.get("agentSession", null)?.mode === EXTENSION_MODE;
    sessionState.set("agentSession", null);
    sessionState.set("agentChat", null);
    // Signed out on purpose: no automatic sign-in in this tab until the user signs in again.
    sessionState.set(AUTO_SIGN_IN_KEY, false);
    this.set({phase: "signed-out", messages: [], conversationId: null});
    try {
      await (extension ? client.closeExtensionSession() : client.signOut());
    } catch {
      // Signing out locally is enough when the backend is gone.
    }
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
    if ((phase === "signed-out" || phase === "signing-in") && this.state.authMode === EXTENSION_MODE) {
      return h("div", {className: "sfi-agent__signin"},
        h("p", {role: "status"}, phase === "signing-in" ? "Connecting the Agent to this org…"
        : "The Agent works in the org this tab is logged in to, with your access here. No separate sign-in."),
        h("button", {type: "button", className: "sfi-action sfi-action--primary", disabled: busy, onClick: () => this.openExtensionSession()},
          phase === "signing-in" ? "Connecting…" : "Connect to this org"),
        error ? h("p", {className: "sfi-unavailable", role: "alert"}, error.message) : null);
    }
    if (phase === "signed-out" || phase === "signing-in") {
      const message = phase !== "signing-in"
        ? "Sign in with Salesforce to chat here. The Agent uses its own sign-in, never this browser's Salesforce session."
        : (this.state.needsUser ? "Salesforce needs you once: allow Orglyst (or log in) in the window that opened. If it shows "
          + "an OAuth error instead, the Agent's login app is missing the \"Manage user data via APIs (api)\" scope."
        : "Signing in with your Salesforce login…");
      return h("div", {className: "sfi-agent__signin"},
        h("p", {role: "status"}, message),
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
          // Extension mode: only this popup can make the Agent's Salesforce requests.
          this.state.authMode === EXTENSION_MODE ? null : h("a", {className: `sfi-agent__ask${question ? "" : " is-disabled"}`,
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
      h("p", {className: "sfi-note"}, this.state.authMode === EXTENSION_MODE
        ? "Salesforce requests run here, with your access in this tab; the Agent gets only their results, never your session, "
          + "and shows any change before making it. "
        : "The Agent signs in to Salesforce itself and shows any change before making it; this browser's Salesforce session "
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
