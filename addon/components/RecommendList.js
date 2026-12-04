/* global React */
/**
 * The list a search box opens: before anything is typed, real subjects from the org; while typing,
 * the ones that match. Each row shows the name, its API name, and the facts that tell it apart
 * (status, type, version, package, last change), like Flow Intelligence's flow list. A listbox the
 * box drives with the arrow keys through aria-activedescendant; a row is chosen with a click or Enter.
 */
const h = React.createElement;

/** Rows drawn at most; typing narrows the rest. */
export const RECOMMEND_LIMIT = 80;

export function RecommendList({id, title, order = null, items = [], loading = false, searching = false, error = null, notes = [], hint = null,
  active = -1, empty = "Nothing to show.", onChoose, onActive = null}) {
  const shown = items.slice(0, RECOMMEND_LIMIT);
  let status = `${items.length.toLocaleString()} ${items.length === 1 ? "result" : "results"}`;
  if (searching) status = "Searching Salesforce…";
  else if (loading && !items.length) status = "Reading from Salesforce…";
  // tabIndex -1: a click inside (a row, the scrollbar) keeps the list open while the box loses focus.
  return h("div", {className: "pa-recs", tabIndex: -1},
    h("div", {className: "pa-recs__head"},
      h("span", {className: `pa-recs__live${loading || searching ? " is-busy" : ""}`, "aria-hidden": "true"}),
      h("strong", null, title),
      order ? h("span", {className: "pa-recs__order"}, order) : null,
      h("span", {className: "pa-recs__count", role: "status"}, status)),
    error ? h("p", {className: "pa-recs__note pa-recs__note--warn"}, `Salesforce did not answer: ${error.message || "try again"}.`) : null,
    loading && !items.length ? h("div", {className: "pa-recs__skeleton", "aria-hidden": "true"}, h("span", null), h("span", null), h("span", null)) : null,
    shown.length ? h("ul", {id, className: "pa-recs__list", role: "listbox", "aria-label": title}, shown.map((entry, index) => h("li", {key: entry.key,
      id: `${id}-${index}`,
      role: "option",
      "aria-selected": index === active ? "true" : "false",
      className: `pa-recs__item${index === active ? " is-active" : ""}`,
      onMouseEnter: () => onActive?.(index),
      onClick: () => onChoose(entry)},
    entry.initials ? h("span", {className: "pa-recs__avatar", "aria-hidden": "true"}, entry.initials) : null,
    h("span", {className: "pa-recs__main"}, h("strong", null, entry.label), entry.sublabel ? h("small", null, entry.sublabel) : null),
    h("span", {className: "pa-recs__facts"},
      (entry.badges || []).map(badge => h("span", {key: badge.text, className: `pa-recs__badge pa-recs__badge--${badge.tone || "muted"}`}, badge.text)),
      (entry.meta || []).map(fact => h("span", {key: fact, className: "pa-recs__meta"}, fact)))))) : null,
    !loading && !searching && !error && !items.length ? h("p", {className: "pa-recs__empty"}, empty) : null,
    items.length > RECOMMEND_LIMIT ? h("p", {className: "pa-recs__more"}, `Showing ${RECOMMEND_LIMIT} of ${items.length.toLocaleString()}: type to narrow the list.`) : null,
    notes.map(note => h("p", {key: note, className: "pa-recs__note"}, note)),
    hint ? h("p", {className: "pa-recs__hint"}, hint) : null);
}
