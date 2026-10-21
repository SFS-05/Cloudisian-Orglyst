import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {THEMES, DEFAULT_APPEARANCE, APPEARANCE_STORAGE_KEY, readAppearance, saveAppearance, applyAppearance, themeById} from "../../addon/shared/themes.js";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)), values};
}

describe("Themes: the choice and where it is kept", () => {
  test("eight themes with their own ids; Ocean in Light until a choice is made", () => {
    assert.equal(THEMES.length, 8);
    assert.equal(new Set(THEMES.map(theme => theme.id)).size, 8);
    assert.deepEqual(readAppearance(memoryStorage()), DEFAULT_APPEARANCE);
    assert.equal(themeById("nope").id, "ocean");
  });

  test("a saved choice is read back; anything unknown or unreadable falls back to the default", () => {
    assert.deepEqual(readAppearance(memoryStorage({[APPEARANCE_STORAGE_KEY]: JSON.stringify({theme: "aurora", mode: "dark"})})),
      {theme: "aurora", mode: "dark"});
    assert.deepEqual(readAppearance(memoryStorage({[APPEARANCE_STORAGE_KEY]: JSON.stringify({theme: "neon", mode: "dim"})})), DEFAULT_APPEARANCE);
    assert.deepEqual(readAppearance(memoryStorage({[APPEARANCE_STORAGE_KEY]: "{not json"})), DEFAULT_APPEARANCE);
    assert.deepEqual(readAppearance({getItem: () => { throw new Error("blocked"); }}), DEFAULT_APPEARANCE);
  });

  test("saving one part keeps the other, and puts both on the page's root element", () => {
    const storage = memoryStorage();
    assert.deepEqual(saveAppearance(storage, {mode: "dark"}), {theme: "ocean", mode: "dark"});
    assert.deepEqual(saveAppearance(storage, {theme: "sunset"}), {theme: "sunset", mode: "dark"});
    assert.deepEqual(JSON.parse(storage.values.get(APPEARANCE_STORAGE_KEY)), {theme: "sunset", mode: "dark"});
    const attributes = {};
    applyAppearance({setAttribute: (name, value) => { attributes[name] = value; }}, {theme: "sunset", mode: "dark"});
    assert.deepEqual(attributes, {"data-orglyst-theme": "sunset", "data-orglyst-mode": "dark"});
  });

  test("popup-themes.css has every theme's colors in Light and Dark (run scripts/build-themes.mjs after a change)", () => {
    const css = readFileSync(new URL("../../addon/popup-themes.css", import.meta.url), "utf8");
    for (const theme of THEMES) {
      if (theme.id !== "ocean") assert.match(css, new RegExp(`:root\\[data-orglyst-theme="${theme.id}"\\] \\{[^}]*--sfir-brand-50: ${theme.base}`));
      assert.match(css, new RegExp(`:root\\[data-orglyst-mode="dark"\\]\\[data-orglyst-theme="${theme.id}"\\] \\{[^}]*--sfir-brand-95:`));
    }
  });
});
