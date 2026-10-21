/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * My profile: who you are signed in as, at the top of the popup.
 *
 * Folded, three facts: your name, your role and when you last logged in.
 * Unfolded, also your username, your full role, your manager and how many
 * Setup changes were made in the org in the last 7 days (Monitor's audit
 * trail; a click opens Monitor). Everything is read from Salesforce as you,
 * only once the popup is open; the profile is kept for this browser tab for
 * a few minutes, so opening the popup again costs nothing.
 */
import {servicesFor, monitorFor, sessionState} from "./popup-services.js";
import {Icon} from "./PopupIcons.js";
import {MONITOR_FOCUS} from "../shared/command-catalog.js";

const h = React.createElement;
const OPEN_KEY = "orglystProfileOpen";
const FRESH_MS = 10 * 60_000;
const AUDIT_LIMIT = 100;

function storedOpen() {
  try {
    return localStorage.getItem(OPEN_KEY) === "true";
  } catch {
    return false;
  }
}

/** "Today, 9:42 AM", "Yesterday, 5:10 PM", "Oct 12, 9:42 AM", or with the year when it is not this year. */
export function loginText(value, now = new Date()) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const time = date.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (day === today) return `Today, ${time}`;
  if (day === today - 86_400_000) return `Yesterday, ${time}`;
  const options = date.getFullYear() === now.getFullYear() ? {month: "short", day: "numeric"} : {month: "short", day: "numeric", year: "numeric"};
  return `${date.toLocaleDateString([], options)}, ${time}`;
}

export default class MyProfile extends React.Component {
  constructor(props) {
    super(props);
    const cached = sessionState.get(this.cacheKey(), null);
    this.state = {open: storedOpen(),
      profile: cached && Date.now() - cached.at < FRESH_MS ? cached.profile : null,
      loading: false,
      error: null,
      changes: null};
    this.controller = null;
    this.mounted = false;
  }

  cacheKey() {
    return `myProfile:${this.props.sfHost}`;
  }

  componentDidMount() {
    this.mounted = true;
    if (this.props.isPopupExpanded) this.load();
  }

  componentDidUpdate(prevProps) {
    if (!prevProps.isPopupExpanded && this.props.isPopupExpanded) this.load();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
  }

  set(update) {
    if (this.mounted) this.setState(update);
  }

  async load() {
    if (this.state.open && !this.state.changes) this.loadChanges();
    if (this.state.profile || this.state.loading) return;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.set({loading: true, error: null});
    try {
      const {page} = await servicesFor(this.props.sfHost, this.props.sfConn, this.props.apiVersion);
      const {identity} = await page.myProfile({signal});
      const profile = {name: identity.name,
        username: identity.username,
        roleName: identity.roleName,
        roleRead: identity.roleRead,
        managerName: identity.managerName,
        profileName: identity.profileName,
        lastLoginDate: identity.lastLoginDate,
        lastLoginRead: identity.lastLoginRead};
      sessionState.set(this.cacheKey(), {at: Date.now(), profile});
      this.set({profile, loading: false});
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({loading: false, error});
    }
  }

  /** Setup changes in the last 7 days: the same audit trail Monitor shows. */
  async loadChanges() {
    this.set({changes: {loading: true}});
    try {
      const monitor = await monitorFor(this.props.sfHost, this.props.sfConn, this.props.apiVersion);
      const audit = await monitor.load("audit", {signal: this.controller?.signal || null});
      this.set({changes: {count: (audit?.events || []).length}});
    } catch (error) {
      if (error?.category !== "cancelled") this.set({changes: {error}});
    }
  }

  toggle = () => {
    const open = !this.state.open;
    try {
      localStorage.setItem(OPEN_KEY, String(open));
    } catch {
      // Only a preference.
    }
    this.setState({open});
    if (open && !this.state.changes && this.props.isPopupExpanded) this.loadChanges();
  };

  changesText() {
    const {changes} = this.state;
    if (!changes || changes.loading) return "Reading the audit trail…";
    if (changes.error) return `Not available: ${changes.error.message || "Salesforce did not answer"}`;
    if (!changes.count) return "No Setup changes in the last 7 days";
    const count = changes.count >= AUDIT_LIMIT ? `${AUDIT_LIMIT}+` : String(changes.count);
    return `${count} change${changes.count === 1 ? "" : "s"} in the last 7 days`;
  }

  render() {
    const {open, profile, loading, error} = this.state;
    const pending = loading && !profile ? "…" : null;
    const role = profile ? (profile.roleName || (profile.roleRead === false ? "Not visible" : "No role")) : null;
    const login = profile ? (loginText(profile.lastLoginDate) || (profile.lastLoginRead === false ? "Not visible" : "Never")) : null;
    const card = (label, value) => h("div", {className: "sfi-profile__card", title: value ? `${label}: ${value}` : label},
      h("small", null, label), h("strong", null, pending || value || "—"));
    return h("section", {className: `sfi-profile${open ? " is-open" : ""}`, "aria-label": "My profile"},
      h("div", {className: "sfi-profile__bar"},
        h("span", {className: "sfi-profile__label"}, "My profile"),
        h("div", {className: "sfi-profile__cards"}, card("User", profile?.name), card("Role", role), card("Last login", login)),
        h("button", {type: "button",
          className: "sfi-profile__toggle",
          "aria-expanded": open ? "true" : "false",
          "aria-controls": "sfi-profile-details",
          "aria-label": open ? "Hide my profile details" : "Show my profile details",
          onClick: this.toggle}, h(Icon, {name: "chevron", size: 16, className: `sfi-profile__chevron${open ? " is-open" : ""}`}))),
      error ? h("p", {className: "sfi-profile__error", role: "alert"}, `Your profile could not be read: ${error.message || "Salesforce did not answer."}`) : null,
      open ? h("div", {id: "sfi-profile-details", className: "sfi-profile__details"},
        h("dl", {className: "sfi-profile__facts"},
          [["Username", profile?.username], ["User role", role], ["Reporting to", profile ? (profile.managerName || "No manager") : null],
            ["Last login", login]].map(([label, value]) => h("div", {key: label}, h("dt", null, label), h("dd", {title: value || undefined}, pending || value || "—")))),
        h("button", {type: "button",
          className: "sfi-profile__changes",
          onClick: () => this.props.onAction?.({type: "monitor", focus: MONITOR_FOCUS.TIMELINE})},
        h(Icon, {name: "clock", size: 16}),
        h("span", null, h("strong", null, "Recent changes"), h("small", null, this.changesText())),
        h(Icon, {name: "chevron", size: 14}))) : null);
  }
}
