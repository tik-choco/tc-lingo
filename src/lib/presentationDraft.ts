import { readShared } from "./sharedBus";

export const PRESENTATION_SCRIPT_TOPIC = "presentation-script";

export interface PresentationDraft {
  title: string;
  script: string;
}

/**
 * Takes the draft Presenter handed over, if any. Presenter opens
 * `#/practice?source=presenter&title=…&script=…` in a new tab; the fragment
 * never reaches a server. The shared-bus record is an alternative channel for
 * the same draft.
 *
 * Both are one-time: refreshing Lingo should open the ordinary topic chooser
 * instead of reopening the original draft. Both are always consumed, so a
 * leftover record cannot reappear after a link has been used.
 */
export function takePresentationDraft(): PresentationDraft | undefined {
  const shared = takeSharedDraft();
  return takeLinkDraft() ?? shared;
}

function takeLinkDraft(): PresentationDraft | undefined {
  const [route, query] = location.hash.split(/\?(.*)/s, 2);
  if (route !== "#/practice" || !query) return;
  const params = new URLSearchParams(query);
  if (params.get("source") !== "presenter") return;

  // Drop the script from the address bar and history entry, usable or not.
  history.replaceState(null, "", `${location.pathname}${location.search}${route}`);

  const script = params.get("script") ?? "";
  return script.trim() ? { title: params.get("title") ?? "", script } : undefined;
}

function takeSharedDraft(): PresentationDraft | undefined {
  const record = readShared(PRESENTATION_SCRIPT_TOPIC);
  if (!record || record.from !== "tc-presenter" || record.cid !== "") return;
  const { title, script } = record.meta;
  if (typeof title !== "string" || typeof script !== "string" || !script.trim()) return;

  try {
    localStorage.removeItem(`tc-shared-${PRESENTATION_SCRIPT_TOPIC}-v1`);
  } catch {
    // The draft is still available for review when storage cannot be cleared.
  }
  return { title, script };
}
