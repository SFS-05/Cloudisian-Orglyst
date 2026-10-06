import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_DATA_ITEMS, summarizeBrowserData, clearBrowserData, snapshotSummary, clearSnapshots, isSecretKey, settingsForExport, settingsForImport
} from "../../addon/shared/browser-data.js";
import {SNAPSHOT_STORE} from "../../addon/shared/change-tracking.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    keys: () => [...data.keys()]};
}

const host = "acme.my.salesforce.com";

describe("Data in this browser", () => {
  test("counts each kind of data for one org, never another's", () => {
    const storage = memoryStorage({[`${host}_commandRecent`]: JSON.stringify([{key: "a"}, {key: "b"}]),
      [`${host}_investigationsSaved`]: JSON.stringify([{id: "inv-1"}]),
      [`${host}_commandPins`]: "not json",
      "other.my.salesforce.com_commandRecent": JSON.stringify([{key: "x"}])});
    const summary = Object.fromEntries(summarizeBrowserData(host, storage).map(item => [item.id, item.count]));
    assert.deepEqual(summary, {commandRecent: 2, commandAnalyzed: 0, commandPins: 0, investigations: 0, investigationsSaved: 1, metadata360Recent: 0});
    assert.ok(summarizeBrowserData(host, storage).find(item => item.id === "commandRecent").bytes > 0);
  });

  test("clears one kind, or all of them, for this org only", () => {
    const storage = memoryStorage(Object.fromEntries([...BROWSER_DATA_ITEMS.map(item => [`${host}${item.suffix}`, "[1]"]),
      ["other.my.salesforce.com_commandRecent", "[1]"], ["popupDarkTheme", "true"]]));
    assert.deepEqual(clearBrowserData(host, storage, ["commandPins"]), ["commandPins"]);
    assert.equal(storage.getItem(`${host}_commandPins`), null);
    assert.equal(storage.getItem(`${host}_commandRecent`), "[1]");
    clearBrowserData(host, storage);
    assert.deepEqual(storage.keys().sort(), ["other.my.salesforce.com_commandRecent", "popupDarkTheme"]);
  });

  test("change-tracking snapshots: this org's days, and deleting only them", async () => {
    const rows = new Map([[`${host}|2026-09-28`, {key: `${host}|2026-09-28`, host}], [`${host}|2026-10-01`, {key: `${host}|2026-10-01`, host}],
      ["other|2026-10-01", {key: "other|2026-10-01", host: "other"}]]);
    const store = {getAll: async name => (name === SNAPSHOT_STORE ? [...rows.values()] : []), delete: async (name, key) => rows.delete(key)};
    assert.deepEqual(await snapshotSummary(store, host), {count: 2, oldest: "2026-09-28", newest: "2026-10-01"});
    assert.equal(await clearSnapshots(store, host), 2);
    assert.deepEqual([...rows.keys()], ["other|2026-10-01"]);
  });
});

describe("Settings file", () => {
  test("credentials are never exported", () => {
    assert.equal(isSecretKey(`${host}_access_token`), true);
    assert.equal(isSecretKey(`${host}_code_verifier`), true);
    assert.equal(isSecretKey("popupDarkTheme"), false);
    const exported = settingsForExport({[`${host}_access_token`]: "00D!secret",
      [`${host}_code_verifier`]: "v",
      popupDarkTheme: "true",
      [`${host}_clientId`]: "consumer-key"});
    assert.deepEqual(Object.keys(exported).sort(), [`${host}_clientId`, "popupDarkTheme"]);
    assert.deepEqual(Object.keys(settingsForExport({flowScannerRules: "[]", popupDarkTheme: "true"}, {filterKeys: ["flowScannerRules"]})), ["flowScannerRules"]);
  });

  test("an imported file cannot set credentials or non-string values", () => {
    const {accepted, skipped} = settingsForImport({[`${host}_access_token`]: "injected", popupDarkTheme: "false", broken: {nested: true}});
    assert.deepEqual(accepted, {popupDarkTheme: "false"});
    assert.deepEqual(skipped.sort(), [`${host}_access_token`, "broken"]);
    assert.deepEqual(settingsForImport({flowScannerRules: "[]", other: "x"}, {filterKeys: ["flowScannerRules"]}).accepted, {flowScannerRules: "[]"});
  });
});
