import { readShared } from "./sharedBus";

export const PRESENTATION_SCRIPT_TOPIC = "presentation-script";

export interface PresentationDraft {
  title: string;
  script: string;
}

/** Presenter publishes the draft, then navigates the current tab to Lingo. */
export function takePresentationDraft(): PresentationDraft | undefined {
  const record = readShared(PRESENTATION_SCRIPT_TOPIC);
  if (!record || record.from !== "tc-presenter" || record.cid !== "") return;
  const { title, script } = record.meta;
  if (typeof title !== "string" || typeof script !== "string" || !script.trim()) return;

  // This topic is a one-time handoff. Refreshing Lingo should open the
  // ordinary topic chooser instead of reopening the original draft.
  try {
    localStorage.removeItem(`tc-shared-${PRESENTATION_SCRIPT_TOPIC}-v1`);
  } catch {
    // The draft is still available for review when storage cannot be cleared.
  }
  return { title, script };
}
