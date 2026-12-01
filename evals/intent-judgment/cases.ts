import { readFileSync } from "node:fs";
import { isIntent, isPracticeScene, isPracticeTaskKind, sanitizeIntentAchievement } from "../../src/lib/intents";
import type { CommunicativeIntent, IntentAchievement, PracticeScene, PracticeTaskKind } from "../../src/lib/intents";

export const LABELS = ["yes", "partial", "no"] as const satisfies readonly IntentAchievement[];
export type Label = (typeof LABELS)[number];
export const LANGUAGES = { targetLanguage: "English", nativeLanguage: "Japanese" } as const;

export interface IntentCase {
  id: string;
  call: "feedback" | "retry";
  kind: PracticeTaskKind;
  intent: CommunicativeIntent;
  scene: PracticeScene;
  topicPrompt: string;
  sourceText: string;
  retryPrompt: string;
  learnerText: string;
  expected: Label;
  accept?: Label[];
  category: string;
  note: string;
}

export function isLabel(value: unknown): value is Label {
  return sanitizeIntentAchievement(value) !== "";
}

export function validateCases(value: unknown): IntentCase[] {
  if (!Array.isArray(value) || !value.length) throw new Error("Dataset must be a nonempty array.");
  const ids = new Set<string>();
  return value.map((entry: unknown, index): IntentCase => {
    if (!entry || typeof entry !== "object") throw new Error(`Case ${index + 1} is not an object.`);
    const c = entry as Record<string, unknown>;
    function require(condition: unknown, field: string): asserts condition {
      if (!condition) throw new Error(`Invalid case ${index + 1}: ${field}`);
    }
    require(typeof c.id === "string" && /^[a-z0-9-]+$/.test(c.id) && !ids.has(c.id), "unique id");
    ids.add(c.id);
    require(c.call === "feedback" || c.call === "retry", "call");
    require(isPracticeTaskKind(c.kind), "kind");
    require(isIntent(c.intent), "intent");
    require(isPracticeScene(c.scene), "scene");
    require(isLabel(c.expected), "expected");
    for (const key of ["topicPrompt", "learnerText", "category", "note"]) {
      require(typeof c[key] === "string" && c[key].trim(), key);
    }
    require(typeof c.sourceText === "string" && (c.kind === "condense" ? c.sourceText.trim() : c.sourceText === ""), "sourceText");
    require((c.kind === "condense") === (c.intent === "summarize"), "kind/intent");
    require(typeof c.retryPrompt === "string" && (c.call === "retry" ? c.retryPrompt.trim() : c.retryPrompt === ""), "retryPrompt");
    if (c.accept !== undefined) {
      require(Array.isArray(c.accept) && c.accept.length === 2 && c.accept.every(isLabel) &&
        new Set(c.accept).size === c.accept.length && c.accept.includes(c.expected), "accept");
    }
    return c as unknown as IntentCase;
  });
}

export function loadCases(): IntentCase[] {
  return validateCases(JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8")));
}
