import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MacWindowBase } from "../../scripts/platform/mac-window-base.js";
import { modalLayer } from "../../scripts/platform/modal-layer.js";
import { confirmDialog } from "../../scripts/shared/confirm-dialog.js";

vi.mock("../../scripts/platform/i18n.js", () => ({
  t: (key) =>
    ({
      cancel: "Cancel",
      confirm: "Confirm",
    })[key] || key,
}));

describe("confirm-dialog", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    modalLayer.destroy();
    global.HTMLElement.prototype.focus = vi.fn(function focus() {
      Object.defineProperty(document, "activeElement", {
        configurable: true,
        value: this,
      });
    });
    global.requestAnimationFrame = vi.fn((callback) => {
      callback();
      return 1;
    });
  });

  class TestWindow extends MacWindowBase {
    constructor() {
      super();
      this._initializeBase();
    }

    _getModalId() {
      return "test-window";
    }

    _getOverlayId() {
      return "testOverlay";
    }

    _getWindowId() {
      return "testWindow";
    }
  }

  function mountWindowDom() {
    document.body.insertAdjacentHTML(
      "beforeend",
      `
        <button type="button" id="opener">Open</button>
        <div class="mac-window-overlay" id="testOverlay" aria-hidden="true">
          <div class="mac-window" id="testWindow">
            <div class="mac-titlebar"></div>
            <div class="mac-window-controls">
              <button type="button" class="mac-window-btn mac-window-btn--close"></button>
              <button type="button" class="mac-window-btn mac-window-btn--minimize"></button>
              <button type="button" class="mac-window-btn mac-window-btn--expand"></button>
            </div>
          </div>
        </div>
      `,
    );
  }

  function readCssRule(selector) {
    const css = readFileSync(resolve(process.cwd(), "styles/bundle.css"), "utf8");
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "m"));
    return match?.[1] || "";
  }

  it("should resolve true when confirm button is clicked", async () => {
    const promise = confirmDialog("Confirm message");
    await Promise.resolve();

    const overlay = document.querySelector(".confirm-dialog-overlay");
    expect(overlay).toBeTruthy();

    overlay?.querySelector(".confirm-dialog__confirm")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );

    await expect(promise).resolves.toBe(true);
  });

  it("should resolve false when dismissed via escape", async () => {
    const promise = confirmDialog("Dismiss message", {
      confirmLabel: "Delete",
      confirmVariant: "danger",
    });
    await Promise.resolve();

    const dialog = document.querySelector(".confirm-dialog");
    expect(dialog?.getAttribute("role")).toBe("alertdialog");
    expect(dialog?.querySelector(".mac-button--danger")).toBeTruthy();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );

    await expect(promise).resolves.toBe(false);
  });

  it("should render above a window modal using an isolated non-transparent dialog layer", async () => {
    mountWindowDom();
    const baseWindow = new TestWindow();
    baseWindow.open();
    await Promise.resolve();

    const promise = confirmDialog("Delete backup?");
    await Promise.resolve();

    const windowOverlay = document.getElementById("testOverlay");
    const confirmOverlay = document.querySelector(".confirm-dialog-overlay");
    const dialog = confirmOverlay?.querySelector(".confirm-dialog");

    expect(Number(confirmOverlay?.style.zIndex || 0)).toBeGreaterThan(
      Number(windowOverlay?.style.zIndex || 0),
    );
    expect(confirmOverlay?.classList.contains("confirm-dialog-overlay")).toBe(true);
    expect(dialog?.classList.contains("confirm-dialog")).toBe(true);

    confirmOverlay?.querySelector(".confirm-dialog__cancel")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    await expect(promise).resolves.toBe(false);
  });

  it("should define an isolated opaque visual layer for confirmation dialogs", () => {
    const overlayRule = readCssRule(".confirm-dialog-overlay");
    const dialogRule = readCssRule(".confirm-dialog");

    expect(overlayRule).toContain("z-index: var(--z-modal)");
    expect(overlayRule).toContain("isolation: isolate");
    expect(overlayRule).toContain("pointer-events: auto");
    expect(dialogRule).toContain("background: var(--mac-dialog-bg)");
    expect(dialogRule).toContain("isolation: isolate");
  });
});
