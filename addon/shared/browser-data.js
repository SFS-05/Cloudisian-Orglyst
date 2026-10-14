/**
 * What Orglyst keeps in this browser, per org, and how to clear it; and which
 * stored keys may travel in a settings file.
 *
 * Everything listed here is identity and history the user created (items
 * opened, components analyzed, investigations, change-tracking snapshots),
 * never record data. Credentials (OAuth access tokens, PKCE verifiers) never
 * leave localStorage: settings export and import skip them. Import-pure.
 */
import {SNAPSHOT_STORE} from "./change-tracking.js";

export const BROWSER_DATA_ITEMS = Object.freeze([
  {id: "commandRecent", area: "Command", label: "Recently viewed", suffix: "_commandRecent"},
  {id: "commandAnalyzed", area: "Command", label: "Recently analyzed (components and questions)", suffix: "_commandAnalyzed"},
  {id: "commandPins", area: "Command", label: "Pinned items", suffix: "_commandPins"},
  {id: "investigations", area: "Investigation Center", label: "Recent investigations", suffix: "_investigations"},
  {id: "investigationsSaved", area: "Investigation Center", label: "Saved investigations", suffix: "_investigationsSaved"},
  {id: "metadata360Recent", area: "Metadata 360", label: "Recently opened components", suffix: "_metadata360Recent"}
].map(Object.freeze));

/** Stored keys that hold credentials: never exported, never imported. */
const SECRET_KEYS = Object.freeze([/_access_token$/i, /_code_verifier$/i, /(^|_)session(id)?$/i]);

export function isSecretKey(key) {
  return SECRET_KEYS.some(pattern => pattern.test(String(key || "")));
}

function entries(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || "[]");
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

/** Each kind of browser data for one org: how many entries and roughly how much space. */
export function summarizeBrowserData(host, storage) {
  return BROWSER_DATA_ITEMS.map(item => {
    const key = `${host}${item.suffix}`;
    const raw = storage.getItem(key);
    return {...item, key, count: raw == null ? 0 : entries(storage, key), bytes: raw == null ? 0 : raw.length * 2};
  });
}

/** Clears the chosen kinds (all of them when ids is null) for one org. */
export function clearBrowserData(host, storage, ids = null) {
  const cleared = [];
  for (const item of BROWSER_DATA_ITEMS) {
    if (ids && !ids.includes(item.id)) continue;
    storage.removeItem(`${host}${item.suffix}`);
    cleared.push(item.id);
  }
  return cleared;
}

/** Monitor's change-tracking snapshots kept for one org (store: an open IDB store wrapper). */
export async function snapshotSummary(store, host) {
  const mine = (await store.getAll(SNAPSHOT_STORE)).filter(item => item?.host === host);
  // Snapshot keys are "<host>|<YYYY-MM-DD>": one per org per day.
  const days = mine.map(item => String(item.key || "").split("|")[1]).filter(Boolean).sort();
  return {count: mine.length, oldest: days[0] || null, newest: days[days.length - 1] || null};
}

export async function clearSnapshots(store, host) {
  const mine = (await store.getAll(SNAPSHOT_STORE)).filter(item => item?.host === host);
  for (const item of mine) await store.delete(SNAPSHOT_STORE, item.key);
  return mine.length;
}

/** The settings file: every stored key except credentials. */
export function settingsForExport(storageEntries, {filterKeys = null} = {}) {
  const output = {};
  for (const [key, value] of Object.entries(storageEntries)) {
    if (isSecretKey(key)) continue;
    if (filterKeys && !filterKeys.some(filter => key.startsWith(filter))) continue;
    output[key] = value;
  }
  return output;
}

/** What an imported settings file may write: string values, never credentials. */
export function settingsForImport(imported, {filterKeys = null} = {}) {
  const accepted = {};
  const skipped = [];
  for (const [key, value] of Object.entries(imported || {})) {
    if (filterKeys && !filterKeys.some(filter => key.startsWith(filter))) continue;
    if (isSecretKey(key) || typeof value !== "string") {
      skipped.push(key);
      continue;
    }
    accepted[key] = value;
  }
  return {accepted, skipped};
}
