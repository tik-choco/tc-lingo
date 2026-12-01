import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyMessages } from "../src/i18n/history";
import { practiceMessages } from "../src/i18n/practice";
import { INTENTS, intentLabelKey, intentPromptList, isIntent, sanitizeKeywords } from "../src/lib/intents";
import { requestFeedback, requestRetryFeedback, requestTopicSuggestion } from "../src/lib/llm";
import type { LlmConnection } from "../src/lib/llmConnection";
import { requestNetworkChat } from "../src/lib/network";
import { parseFeedback, parseTopicSuggestion } from "../src/lib/parse";
import { addAttempt, addTopic, attemptsForTopic, loadTopics, nextRoundFor, sanitizeAttempts, sanitizeTopics, updateTopic } from "../src/lib/topics";

vi.mock("../src/lib/network", () => ({ requestNetworkChat: vi.fn() }));

const createdAt = "2026-11-14T12:00:00.000Z";
const legacyTopic = { id: "topic", title: "Travel", prompt: "Compare trains and cars.", custom: true, createdAt };
const legacyAttempt = {
  id: "attempt", topicId: "topic", round: 1, createdAt, original: "Trains are cheaper.", corrected: "Trains are cheaper.",
  reasons: "", retryPrompt: "Compare buses and bicycles.", retryAnswer: "",
};
const rawKeywords = ["  cost ", "", null, " ", "speed", 7, "comfort", "distance", "route", "frequency", "extra"];
const cleanKeywords = ["cost", "speed", "comfort", "distance", "route", "frequency"];

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal("window", new EventTarget());
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("communicative intents and keyword hints", () => {
  it("has twelve unique ids with translated labels in each locale", () => {
    expect(new Set(INTENTS).size).toBe(12);
    for (const intent of INTENTS) {
      expect(isIntent(intent)).toBe(true);
      expect(intentPromptList()).toContain(intent + " (");
      for (const messages of Object.values(practiceMessages)) {
        expect(Object.hasOwn(messages, intentLabelKey(intent))).toBe(true);
      }
    }
    expect(isIntent("")).toBe(false);
    expect(isIntent("unknown")).toBe(false);
    expect(isIntent(4)).toBe(false);
    for (const messages of Object.values(practiceMessages)) {
      for (const key of ["practice-keyword-hint-show", "practice-keyword-hint-hide", "practice-previous-recall-hint", "practice-unaided-badge"]) {
        expect(Object.hasOwn(messages, key)).toBe(true);
      }
    }
    for (const messages of Object.values(historyMessages)) {
      expect(messages["history-hint-used"]).toBeTruthy();
    }
  });

  it("normalizes stored fields without dropping legacy records or unknown intent ids", () => {
    expect(sanitizeKeywords(rawKeywords)).toEqual(cleanKeywords);
    const [old, current, foreign] = sanitizeTopics([
      legacyTopic, { ...legacyTopic, intent: "comparison", keywords: rawKeywords },
      { ...legacyTopic, intent: "foreign-id" },
    ]);
    expect(old).toMatchObject({ intent: "", keywords: [], updatedAt: createdAt });
    expect(current).toMatchObject({ intent: "comparison", keywords: cleanKeywords });
    expect(foreign).toMatchObject({ intent: "", keywords: [] });
    const [oldAttempt, currentAttempt] = sanitizeAttempts([
      legacyAttempt,
      { ...legacyAttempt, usedKeywordHint: true, peekedPrevious: true, retryKeywords: rawKeywords, retryUsedKeywordHint: true },
    ]);
    expect(oldAttempt).toMatchObject({ usedKeywordHint: false, peekedPrevious: false, retryKeywords: [], retryUsedKeywordHint: false });
    expect(currentAttempt).toMatchObject({ usedKeywordHint: true, peekedPrevious: true, retryKeywords: cleanKeywords, retryUsedKeywordHint: true });
    expect(sanitizeTopics([{ ...legacyTopic, keywords: "not an array" }, { ...legacyTopic, intent: 1 }])).toEqual([]);
    expect(sanitizeAttempts([{ ...legacyAttempt, peekedPrevious: "true" }, { ...legacyAttempt, retryUsedKeywordHint: null }])).toEqual([]);
  });

  it("sanitizes LLM hints using the same rules and defaults missing fields", () => {
    const topic = { title: "Travel", prompt: "Compare trains and cars." };
    expect(parseTopicSuggestion(JSON.stringify({ ...topic, intent: "comparison", keywords: rawKeywords })))
      .toMatchObject({ intent: "comparison", keywords: cleanKeywords });
    expect(parseTopicSuggestion(JSON.stringify(topic))).toMatchObject({ intent: "", keywords: [] });
    const feedback = { corrected: "Trains are cheaper.", retryPrompt: "Compare buses and bicycles." };
    expect(parseFeedback(JSON.stringify({ ...feedback, intent: "comparison", retryKeywords: rawKeywords })))
      .toMatchObject({ ...feedback, intent: "comparison", retryKeywords: cleanKeywords });
    expect(parseFeedback(JSON.stringify({ ...feedback, intent: "invalid", retryKeywords: "bad" })))
      .toMatchObject({ ...feedback, intent: "", retryKeywords: [] });
  });

  it("keeps all three same-topic rounds and stores inferred intent without changing the prompt", () => {
    const topic = addTopic({ title: legacyTopic.title, prompt: legacyTopic.prompt, custom: true });
    updateTopic(topic.id, { intent: "comparison" });
    expect(loadTopics()[0]).toMatchObject({ intent: "comparison", prompt: topic.prompt });
    for (const round of [1, 2, 3] as const) {
      expect(nextRoundFor(topic.id)).toBe(round);
      addAttempt({ topicId: topic.id, round, original: "Trains are cheaper.", peekedPrevious: round === 2 });
    }
    expect(nextRoundFor(topic.id)).toBeNull();
    expect(attemptsForTopic(topic.id).map((a) => [a.round, a.peekedPrevious])).toEqual([[1, false], [2, true], [3, false]]);
  });
});

describe("practice LLM requests", () => {
  const connection: LlmConnection = { kind: "network", roomId: "test-room", model: "test-model", reasoningEffort: "none" };
  const params = { connection, targetLanguage: "English", nativeLanguage: "Japanese" };
  const chat = vi.mocked(requestNetworkChat);

  it("requests a fixed intent and short target-language keywords with a topic", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({ title: "Travel", prompt: legacyTopic.prompt, intent: "comparison", keywords: ["cost", "speed"] }));
    expect(await requestTopicSuggestion({ ...params, recentTitles: ["Daily life"], levelHint: "LEVEL_HINT" }))
      .toMatchObject({ intent: "comparison", keywords: ["cost", "speed"] });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain(intentPromptList());
    expect(messages[0].content).toContain("Vary the communicative intents suggested by recentTitles");
    expect(messages[0].content).toContain('"keywords" (an array of 2-4 short English keywords');
    expect(messages[0].content).toContain("LEVEL_HINT");
  });

  it("requests transfer on a different subject, infers a missing intent and retains reading aids", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({
      corrected: "火车更便宜。", correctedReading: "Huǒchē gèng piányi.", retryPrompt: "比较自行车和公交车。",
      retryPromptReading: "Bǐjiào zìxíngchē hé gōngjiāochē.", intent: "comparison", retryKeywords: ["价格", "速度"],
    }));
    const feedback = await requestFeedback({ ...params, targetLanguage: "Chinese (Simplified)", topicPrompt: "比较火车和汽车。", userText: "火车便宜。", intent: "" });
    const messages = chat.mock.calls[0][1];
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ intent: "" });
    expect(messages[0].content).toContain("SAME communicative intent on a DIFFERENT");
    expect(messages[0].content).toContain("infer the topic's main communicative intent");
    expect(messages[0].content).toContain('"retryKeywords"');
    expect(messages[0].content).toContain('"retryPromptReading"');
    expect(feedback).toMatchObject({ intent: "comparison", retryKeywords: ["价格", "速度"] });
  });

  it("sends the intent when checking the retry and asks for communicative-goal feedback", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({ corrected: "Buses are faster.", reasons: "Explanation" }));
    await requestRetryFeedback({ ...params, topicPrompt: legacyTopic.prompt, retryPrompt: legacyAttempt.retryPrompt, retryAnswer: "Bus faster", intent: "comparison" });
    const messages = chat.mock.calls[0][1];
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ intent: "comparison" });
    expect(messages[0].content).toContain('In "reasons", also briefly note if the answer did not actually accomplish the given communicative intent');
  });
});
