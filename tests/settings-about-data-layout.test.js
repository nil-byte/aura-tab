import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerAboutContent } from "../scripts/domains/settings/content-core.js";
import { registerDataContent } from "../scripts/domains/settings/content-data.js";

function createWindowStub() {
  const renderers = new Map();
  return {
    registerContentRenderer: vi.fn((key, renderer) => {
      renderers.set(key, renderer);
    }),
    getRenderer(key) {
      return renderers.get(key);
    },
    close: vi.fn(),
  };
}

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("settings about/data layout", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    chrome.runtime.getManifest = vi.fn(() => ({
      name: "Aura Tab",
      version: "9.9.9",
    }));
  });

  it("data page should render a single-column data settings flow", () => {
    const win = createWindowStub();
    const container = document.createElement("div");

    registerDataContent(win);
    const renderer = win.getRenderer("data");

    expect(typeof renderer).toBe("function");
    void renderer(container);

    expect(container.querySelector(".data-page-layout")).toBeTruthy();
    expect(container.querySelector(".data-page-main")).toBeNull();
    expect(container.querySelector(".data-page-backups")).toBeNull();
    expect(container.querySelector(".data-settings-section.data-settings-section--manager")).toBeTruthy();
    expect(container.querySelector(".data-settings-section.data-settings-section--local")).toBeTruthy();
    expect(container.querySelector(".data-settings-section.data-settings-section--cloud")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row__copy")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row__actions")).toBeTruthy();
    expect(container.querySelector(".data-settings-form")).toBeTruthy();
    expect(container.querySelector(".data-settings-actions")).toBeTruthy();

    expect(container.querySelector('[data-i18n="settingsDataSection"]')).toBeNull();
    expect(container.querySelector('[data-i18n="localBackupSection"]')).toBeTruthy();
    expect(container.querySelector('[data-i18n="settingsQuicklinksSection"]')).toBeNull();
    expect(container.querySelector('[data-i18n="macSettingsLinksImportExport"]')).toBeNull();
    expect(container.querySelector("#macExportLinks")).toBeNull();
    expect(container.querySelector("#macImportBookmarks")).toBeNull();
    expect(container.querySelector('[data-i18n="macSettingsDataDesc"]')).toBeTruthy();
    expect(container.querySelector('[data-i18n="macSettingsDataDescV2"]')).toBeNull();
    expect(container.querySelector(".data-settings-section--local .mac-settings-row")).toBeNull();
    expect(container.querySelector(".data-settings-section--local .data-settings-section__desc")).toBeNull();
    expect(container.querySelector(".data-settings-form")).toBeTruthy();
    expect(container.querySelector(".backup-card")).toBeNull();
    expect(container.querySelector('[data-i18n="settingsPrivacySection"]')).toBeNull();
    expect(
      container.querySelector(
        'a[href="https://nil-byte.github.io/aura-tab-privacy-policy/"]',
      ),
    ).toBeNull();
  });

  it("about page should render compact brand, shortcut, and resource sections without privacy block", async () => {
    const win = createWindowStub();
    const container = document.createElement("div");

    registerAboutContent(win);
    const renderer = win.getRenderer("about");

    expect(typeof renderer).toBe("function");
    renderer(container);
    await flushAsync();

    expect(container.querySelector(".mac-about-header")).toBeTruthy();
    expect(container.querySelector(".mac-about-header--hero")).toBeTruthy();
    expect(container.querySelector(".mac-about-description")).toBeTruthy();
    expect(container.querySelector(".mac-about-privacy")).toBeNull();
    expect(container.querySelector('[data-i18n="settingsPrivacySection"]')).toBeNull();

    const links = Array.from(container.querySelectorAll(".mac-about-link-btn"));
    expect(links).toHaveLength(3);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://github.com/nil-byte/aura-tab",
      "https://nil-byte.github.io/aura-tab/",
      "https://nil-byte.github.io/aura-tab-privacy-policy/",
    ]);
    expect(
      container.querySelector(
        'a[href="https://nil-byte.github.io/aura-tab/"] .mac-about-link-icon--homepage',
      ),
    ).toBeTruthy();

    const shortcutButtons = Array.from(
      container.querySelectorAll(".mac-shortcut-btn[data-shortcut-action]"),
    );
    expect(shortcutButtons).toHaveLength(2);
    expect(shortcutButtons.every((button) => button.classList.contains("mac-keycap"))).toBe(true);

    const keycaps = Array.from(container.querySelectorAll(".mac-keycap"));
    expect(keycaps).toHaveLength(4);
  });
});
