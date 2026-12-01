// Shared taxonomy for communicative abilities, independent of topic subject.
export type CommunicativeIntent =
  | "definition" | "description" | "experience" | "opinion" | "cause"
  | "comparison" | "procedure" | "mechanism" | "limitation" | "proposal"
  | "request" | "plan" | "summarize";

const INTENT_DESCRIPTIONS: Record<CommunicativeIntent, string> = {
  definition: "define a term/concept",
  description: "describe a thing/place/person",
  experience: "recount a past experience",
  opinion: "state and support an opinion",
  cause: "explain causes/reasons/effects",
  comparison: "compare/contrast",
  procedure: "explain steps/how to do",
  mechanism: "explain how something works",
  limitation: "explain a problem/limitation/drawback",
  proposal: "propose a solution/idea",
  request: "ask for or politely request something",
  plan: "describe future plans/intentions",
  summarize: "summarize/condense information into key points",
};

export const INTENTS: readonly CommunicativeIntent[] = [
  "definition", "description", "experience", "opinion", "cause",
  "comparison", "procedure", "mechanism", "limitation", "proposal",
  "request", "plan", "summarize",
];

export function isIntent(v: unknown): v is CommunicativeIntent {
  return typeof v === "string" && INTENTS.some((intent) => intent === v);
}

export function intentLabelKey(i: CommunicativeIntent): string {
  return `practice-intent-${i}`;
}

export function intentPromptList(kind?: PracticeTaskKind): string {
  // The explain prompt retains its original taxonomy; summarization of a
  // supplied paragraph is trained by condense tasks instead.
  return INTENTS.filter((i) => kind !== "explain" || i !== "summarize")
    .map((i) => `${i} (${INTENT_DESCRIPTIONS[i]})`).join(", ");
}

export type IntentAchievement = "" | "yes" | "partial" | "no";

export function sanitizeIntentAchievement(value: unknown): IntentAchievement {
  return value === "yes" || value === "partial" || value === "no" ? value : "";
}

export type PracticeScene = "" | "presentation" | "meeting" | "interview" | "daily" | "travel" | "business-writing";

export type PracticeTaskKind = "explain" | "condense";

export function isPracticeTaskKind(value: unknown): value is PracticeTaskKind {
  return value === "explain" || value === "condense";
}

export const PRACTICE_SCENES: readonly PracticeScene[] = [
  "", "presentation", "meeting", "interview", "daily", "travel", "business-writing",
];

export function isPracticeScene(value: unknown): value is PracticeScene {
  return typeof value === "string" && PRACTICE_SCENES.some((scene) => scene === value);
}

export function sceneLabelKey(scene: PracticeScene): string {
  return `practice-scene-${scene || "general"}`;
}

const SCENE_GUIDANCE: Record<PracticeScene, string> = {
  "": "",
  presentation: "Presentation: use clear spoken explanation for an audience, signposting, and concise, semi-formal language.",
  meeting: "Meeting: use concise, collaborative, semi-formal language.",
  interview: "Interview: use structured, confident, first-person expression.",
  daily: "Daily conversation: use casual, natural language.",
  travel: "Travel: use practical, polite language.",
  "business-writing": "Business writing: use a polite, concise written register.",
};

export function scenePromptGuidance(scene: PracticeScene): string {
  return SCENE_GUIDANCE[scene];
}

/** Shared by LLM response parsing and persisted topic/attempt backfills. */
export function sanitizeKeywords(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
      .map((item) => item.trim()).filter(Boolean).slice(0, 6)
    : [];
}
