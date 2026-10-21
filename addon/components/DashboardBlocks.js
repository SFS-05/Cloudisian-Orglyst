/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * The building blocks every Orglyst dashboard shares ("On this page", Record 360,
 * Object & impact): a header, key numbers as tiles, shares as a stacked bar,
 * counts compared on one scale, access badges and sections. Presentational
 * only; every value they show comes from the caller's evidence.
 */
const h = React.createElement;

export function dateTime(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/** "5 min ago", "3 h ago", "2 d ago"; older dates as a date. */
export function ago(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return String(value);
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 30 * 24 * 60) return `${Math.round(minutes / (24 * 60))} d ago`;
  return new Date(time).toLocaleDateString();
}

export function count(value, noun) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

export function initials(name) {
  return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();
}

export function Badge({ok, label, unknown = false}) {
  const tone = unknown ? "unknown" : (ok ? "yes" : "no");
  return h("span", {className: `tp-badge tp-badge--${tone}`, title: unknown ? `${label}: unknown` : `${label}: ${ok ? "yes" : "no"}`},
    unknown ? "?" : (ok ? "✓" : "✗"), " ", label);
}

export function Fact({label, value}) {
  if (value == null || value === "") return null;
  return h("div", {className: "tp-fact"}, h("span", null, label), h("strong", null, String(value)));
}

export function Section({title, aside, children}) {
  return h("div", {className: "tp-section"},
    title ? h("div", {className: "tp-section__head"}, h("h4", null, title), aside ? h("span", {className: "tp-muted tp-small"}, aside) : null) : null,
    ...React.Children.toArray(children));
}

export function PartError({error}) {
  return error ? h("p", {className: "tp-muted tp-small"}, `Not available: ${error.message}`) : null;
}

/** A header: what it is, its name and API name, and its status chips. */
export function Hero({eyebrow, title, code, chips = [], avatar = null}) {
  return h("div", {className: "tp-hero"},
    avatar ? h("span", {className: "tp-hero__avatar", "aria-hidden": "true"}, avatar) : null,
    h("div", {className: "tp-hero__body"},
      h("small", {className: "tp-hero__eyebrow"}, eyebrow),
      h("strong", {className: "tp-hero__title"}, title),
      code ? h("code", {className: "tp-hero__code"}, code) : null,
      chips.filter(Boolean).length ? h("div", {className: "tp-chips"}, chips.filter(Boolean).map(chip => h("span", {key: chip.label,
        className: `tp-chip${chip.tone ? ` tp-chip--${chip.tone}` : ""}`,
        title: chip.title || undefined}, chip.label))) : null));
}

/** Key numbers as tiles. A tile without a value is left out; "—" says Salesforce did not answer. */
export function Stats({items}) {
  const shown = items.filter(item => item && item.value !== undefined);
  return shown.length ? h("div", {className: "tp-stats"}, shown.map(item => h("div", {key: item.label,
    className: `tp-stat${item.tone ? ` tp-stat--${item.tone}` : ""}`,
    title: item.title || undefined},
  h("strong", null, item.value == null ? "—" : item.value),
  h("span", null, item.label),
  item.hint ? h("small", null, item.hint) : null))) : null;
}

/** Shares of a whole as one stacked bar with its legend (e.g. an object's field types). */
export function Mix({parts}) {
  const total = parts.reduce((sum, item) => sum + item.count, 0);
  if (!total) return null;
  return h("div", {className: "tp-mix"},
    h("div", {className: "tp-mix__bar", role: "img", "aria-label": parts.map(item => `${item.group} ${item.count}`).join(", ")},
      parts.map((item, index) => h("span", {key: item.group,
        className: `tp-mix__part tp-mix__part--${index}`,
        style: {width: `${(item.count / total) * 100}%`},
        title: `${item.group}: ${item.count}`}))),
    h("ul", {className: "tp-mix__legend"}, parts.map((item, index) => h("li", {key: item.group},
      h("span", {className: `tp-mix__dot tp-mix__part--${index}`, "aria-hidden": "true"}), item.group, h("strong", null, item.count)))));
}

/** Counts compared on one scale (e.g. records you own per object). */
export function Bars({rows, format = value => value.toLocaleString(), max = null}) {
  const top = max ?? Math.max(1, ...rows.map(row => row.value || 0));
  return h("ul", {className: "tp-bars"}, rows.map(row => h("li", {key: row.label, title: row.title || undefined},
    h("span", {className: "tp-bars__label"}, row.label),
    h("span", {className: "tp-bars__track"}, row.value ? h("span", {className: `tp-bars__fill${row.tone ? ` tp-bars__fill--${row.tone}` : ""}`,
      style: {width: `${Math.min(100, (row.value / top) * 100)}%`}}) : null),
    h("strong", null, row.value == null ? "—" : format(row.value)))));
}

/** A row of tabs (the same look as Org Explorer's). */
export function Tabs({tabs, active, onSelect, label}) {
  return h("div", {className: "sfi-x__tabs", role: "tablist", "aria-label": label},
    tabs.map(tab => h("button", {key: tab.id,
      type: "button",
      role: "tab",
      className: `sfi-x__tab${tab.id === active ? " is-active" : ""}`,
      "aria-selected": tab.id === active ? "true" : "false",
      onClick: () => onSelect(tab.id)}, tab.badge != null ? [tab.label, h("span", {key: "badge", className: "sfi-x__tab-count"}, tab.badge)] : tab.label)));
}
