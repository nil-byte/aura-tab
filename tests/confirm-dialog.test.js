import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmDialog } from "../scripts/shared/confirm-dialog.js";

vi.mock("../scripts/platform/i18n.js", () => ({
  t: (key) =>
    ({
      cancel: "Cancel",
      confirm: "Confirm",
    })[key] || key,
}));

describe("confirm-dialog", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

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
});
