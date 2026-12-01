// Shared taxonomy for communicative abilities, independent of topic subject.
export type CommunicativeIntent =
  | "definition" | "description" | "experience" | "opinion" | "cause"
  | "comparison" | "procedure" | "mechanism" | "limitation" | "proposal"
  | "request" | "plan";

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
};

export const INTENTS: readonly CommunicativeIntent[] = [
  "definition", "description", "experience", "opinion", "cause",
  "comparison", "procedure", "mechanism", "limitation", "proposal",
  "request", "plan",
];

export function isIntent(v: unknown): v is CommunicativeIntent {
  return typeof v === "string" && INTENTS.some((intent) => intent === v);
}

export function intentLabelKey(i: CommunicativeIntent): string {
  return `practice-intent-${i}`;
}

export function intentPromptList(): string {
  return INTENTS.map((i) => `${i} (${INTENT_DESCRIPTIONS[i]})`).join(", ");
}

/** Shared by LLM response parsing and persisted topic/attempt backfills. */
export function sanitizeKeywords(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
      .map((item) => item.trim()).filter(Boolean).slice(0, 6)
    : [];
}
