import { describe, expect, it, vi } from "vitest";
import { registerDockContent } from "../scripts/domains/settings/content-dock.js";

function createWindowStub() {
  const renderers = new Map();
  return {
    registerContentRenderer: vi.fn((key, renderer) => {
      renderers.set(key, renderer);
    }),
    getRenderer(key) {
      return renderers.get(key);
    },
  };
}

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("settings dock layout", () => {
  it("should not render the removed icon cache settings section", async () => {
    chrome.storage.sync.get = vi.fn(async () => ({}));
    chrome.storage.local.get = vi.fn(async () => ({}));
    chrome.storage.local.set = vi.fn(async () => true);

    const win = createWindowStub();
    const container = document.createElement("div");

    registerDockContent(win);
    const renderer = win.getRenderer("dock");

    expect(typeof renderer).toBe("function");
    renderer(container);
    await flushAsync();

    expect(container.querySelector("#macIconCacheTTL")).toBeNull();
    expect(container.querySelector("#macClearIconCache")).toBeNull();
    expect(container.textContent).not.toContain("i18n:iconCacheSectionTitle");
  });
});
