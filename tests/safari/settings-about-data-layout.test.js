import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { registerAboutContent } from "../../scripts/domains/settings/content-core.js";
import { registerDataContent } from "../../scripts/domains/settings/content-data.js";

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
    expect(container.querySelector(".data-settings-section.data-settings-section--manager")).toBeTruthy();
    expect(container.querySelector(".data-settings-section.data-settings-section--local")).toBeTruthy();
    expect(container.querySelector(".data-settings-section.data-settings-section--cloud")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row__copy")).toBeTruthy();
    expect(container.querySelector(".data-settings-inline-row__actions")).toBeTruthy();
    expect(container.querySelector(".data-settings-form")).toBeTruthy();
    expect(container.querySelector(".data-settings-actions")).toBeTruthy();
    expect(container.querySelectorAll(".mac-button-group--fixed")).toHaveLength(2);

    expect(container.querySelector('[data-i18n="localBackupSection"]')).toBeTruthy();
    expect(container.querySelector('[data-i18n="macSettingsDataDesc"]')).toBeTruthy();
  });

  it("data page fixed button groups should have a dedicated CSS rule", () => {
    const cssPath = resolve(process.cwd(), "styles/bundle.css");
    const css = readFileSync(cssPath, "utf8");

    expect(css).toContain(".mac-button-group--fixed .mac-button");
    // Unified with the Chrome stylesheet: fixed groups share one action button width.
    expect(css).toMatch(/\.mac-button-group--fixed \.mac-button \{\s*width: var\(--mac-action-button-width\);/);
  });

  it("about page should render compact brand, shortcut, and resource sections", async () => {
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
    expect(
      container.querySelector(
        'a[href="https://nil-byte.github.io/aura-tab-privacy-policy/"] .mac-about-link-icon--privacy',
      ),
    ).toBeTruthy();

    const resourceIcons = Array.from(container.querySelectorAll(".mac-about-link-icon"));
    expect(resourceIcons).toHaveLength(3);
    expect(
      resourceIcons.every(
        (icon) =>
          icon.getAttribute("width") === "16" &&
          icon.getAttribute("height") === "16",
      ),
    ).toBe(true);

    const shortcutButtons = Array.from(
      container.querySelectorAll(".mac-shortcut-btn[data-shortcut-action]"),
    );
    expect(shortcutButtons).toHaveLength(2);
    expect(shortcutButtons.every((button) => button.classList.contains("mac-keycap"))).toBe(true);

    const keycaps = Array.from(container.querySelectorAll(".mac-keycap"));
    expect(keycaps).toHaveLength(4);
  });
});
