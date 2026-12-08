import assert from "node:assert/strict";
import test from "node:test";

import {
  detectInitialLang,
  getCurrentLang,
  langHeaders,
  normalizeLang,
  setCurrentLang,
  tr,
} from "../src/lib/lang.ts";
import { landingPrimaryAction } from "../src/lib/landingState.ts";

test("normalizeLang parses zh and en variants cleanly", () => {
  assert.equal(normalizeLang("en"), "en");
  assert.equal(normalizeLang("en-US"), "en");
  assert.equal(normalizeLang("zh"), "zh");
  assert.equal(normalizeLang("zh-CN"), "zh");
  assert.equal(normalizeLang("fr-FR"), null);
  assert.equal(normalizeLang(""), null);
});

test("setCurrentLang updates tr() and langHeaders() cleanly", () => {
  const prev = getCurrentLang();
  try {
    setCurrentLang("en");
    assert.equal(getCurrentLang(), "en");
    assert.equal(tr("中文文案", "English copy"), "English copy");
    assert.deepEqual(langHeaders(), {
      "X-FT-Lang": "en",
      "Accept-Language": "en-US,en;q=0.9",
    });

    setCurrentLang("zh");
    assert.equal(getCurrentLang(), "zh");
    assert.equal(tr("中文文案", "English copy"), "中文文案");
    assert.deepEqual(langHeaders(), {
      "X-FT-Lang": "zh",
      "Accept-Language": "zh-CN,zh;q=0.9",
    });
  } finally {
    setCurrentLang(prev);
  }
});

test("detectInitialLang defaults safely to zh in Node environment", () => {
  assert.equal(detectInitialLang(), "zh");
});

test("landingPrimaryAction localizes both guest and workspace actions", () => {
  assert.deepEqual(landingPrimaryAction(null, "zh"), { kind: "guest", label: "以访客身份体验" });
  assert.deepEqual(landingPrimaryAction(null, "en"), { kind: "guest", label: "Continue as Guest" });
  assert.deepEqual(
    landingPrimaryAction({ id: "owner", kind: "owner", expiresAt: null }, "en"),
    { kind: "workspace", label: "Open Workspace", to: "/ai/news" },
  );
});
