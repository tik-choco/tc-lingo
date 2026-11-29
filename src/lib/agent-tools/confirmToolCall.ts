import { t } from "../../i18n";
import { registerShortcutHandler, SHORTCUT_PRIORITY } from "../keyboard";

type ConfirmationRequest = { tool: string; title: string; arguments: unknown };

function showConfirmation(req: ConfirmationRequest, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "card-panel agent-tool-confirm";
    dialog.setAttribute("aria-label", t("agent-tools-confirm-heading"));
    const heading = document.createElement("h2");
    heading.textContent = t("agent-tools-confirm-heading");
    const title = document.createElement("strong");
    title.textContent = req.title;
    const tool = document.createElement("code");
    tool.textContent = req.tool;
    const summary = document.createElement("p");
    summary.className = "agent-tool-summary";
    const compact = JSON.stringify(req.arguments);
    summary.textContent = compact.length > 400 ? `${compact.slice(0, 400)}…` : compact;
    const details = document.createElement("details");
    const toggle = document.createElement("summary");
    toggle.textContent = t("agent-tools-show-full");
    const full = document.createElement("pre");
    full.className = "agent-tool-full-arguments";
    full.tabIndex = 0;
    full.textContent = JSON.stringify(req.arguments, null, 2);
    details.append(toggle, full);
    const buttons = document.createElement("div");
    buttons.className = "button-row";
    const deny = document.createElement("button");
    deny.type = "button";
    deny.autofocus = true;
    deny.textContent = t("agent-tools-deny");
    const allow = document.createElement("button");
    allow.type = "button";
    allow.className = "primary-button";
    allow.textContent = t("agent-tools-allow");
    buttons.append(deny, allow);
    dialog.append(heading, title, tool, summary, details, buttons);

    let settled = false;
    let unregister = () => {};
    function finish(approved: boolean) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      unregister();
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(approved && !signal.aborted);
    }
    const abort = () => finish(false);
    deny.addEventListener("click", () => finish(false));
    allow.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(false); });
    dialog.addEventListener("close", () => finish(false));
    try {
      if (signal.aborted) { finish(false); return; }
      signal.addEventListener("abort", abort, { once: true });
      document.body.append(dialog);
      dialog.showModal();
      unregister = registerShortcutHandler(SHORTCUT_PRIORITY.overlay, (event) => {
        if (event.key !== "Escape") return false;
        finish(false);
        return true;
      }, { modal: true });
      deny.focus();
    } catch {
      finish(false);
    }
  });
}

// Reject overlapping confirmations rather than queueing requests that may expire.
let confirming = false;

export async function confirmToolCall(req: ConfirmationRequest, signal: AbortSignal): Promise<boolean> {
  if (confirming || signal.aborted) return false;
  confirming = true;
  try {
    return await showConfirmation(req, signal);
  } catch {
    return false;
  } finally {
    confirming = false;
  }
}
