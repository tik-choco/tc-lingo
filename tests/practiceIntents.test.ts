import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyMessages } from "../src/i18n/history";
import { practiceMessages } from "../src/i18n/practice";
import { settingsMessages } from "../src/i18n/settings";
import { INTENTS, intentLabelKey, intentPromptList, isIntent, isPracticeScene, PRACTICE_SCENES, sanitizeKeywords, sceneLabelKey, scenePromptGuidance } from "../src/lib/intents";
import { planTopicFanOut, requestFeedback, requestRetryFeedback, requestTopicSuggestion } from "../src/lib/llm";
import type { LlmConnection } from "../src/lib/llmConnection";
import { requestNetworkChat } from "../src/lib/network";
import { parseFeedback, parseRetryFeedback, parseTopicSuggestion } from "../src/lib/parse";
import { loadSettings, saveSettings } from "../src/lib/settings";
import { addAttempt, addTopic, attemptsForTopic, loadAttempts, loadTopics, nextRoundFor, sanitizeAttempts, sanitizeTopics, updateAttempt, updateTopic } from "../src/lib/topics";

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

  it("has seven scene IDs including general and translated scene/result/settings labels", () => {
    expect(new Set(PRACTICE_SCENES).size).toBe(7);
    for (const scene of PRACTICE_SCENES) {
      expect(isPracticeScene(scene)).toBe(true);
      if (scene) expect(scenePromptGuidance(scene)).not.toBe("");
      else expect(scenePromptGuidance(scene)).toBe("");
      for (const messages of Object.values(practiceMessages)) {
        expect(Object.hasOwn(messages, sceneLabelKey(scene))).toBe(true);
      }
    }
    expect(sceneLabelKey("")).toBe("practice-scene-general");
    expect(isPracticeScene("invalid")).toBe(false);
    expect(isPracticeScene(3)).toBe(false);
    for (const messages of Object.values(practiceMessages)) {
      for (const key of ["practice-achieved-unaided", "practice-achieved", "practice-achieved-partial", "practice-achieved-no"] as const) {
        expect(messages[key].match(/\{[^}]+\}/g)).toEqual(["{intent}"]);
      }
    }
    for (const messages of Object.values(settingsMessages)) {
      for (const key of ["settings-practice-heading", "settings-practice-subjects-label", "settings-practice-subjects-placeholder", "settings-practice-scene-label"] as const) {
        expect(messages[key]).toBeTruthy();
      }
    }
    for (const messages of Object.values(historyMessages)) {
      for (const key of ["history-achievement-yes", "history-achievement-partial", "history-achievement-no"] as const) {
        expect(messages[key]).toBeTruthy();
      }
    }
  });

  it("backfills legacy settings, sanitizes subjects and scene on load, and round-trips preferences", () => {
    expect(loadSettings()).toMatchObject({ practiceSubjects: "", practiceScene: "" });
    localStorage.setItem("tc-lingo:settings-v1", JSON.stringify({ tasks: {}, practiceSubjects: "  cooking, soccer\nmusic  ", practiceScene: "presentation" }));
    const settings = loadSettings();
    expect(settings).toMatchObject({ practiceSubjects: "cooking, soccer\nmusic", practiceScene: "presentation" });
    saveSettings({ ...settings, practiceSubjects: "  " + "x".repeat(550) + "  ", practiceScene: "meeting" });
    expect(loadSettings()).toMatchObject({ practiceSubjects: "x".repeat(500), practiceScene: "meeting" });
    localStorage.setItem("tc-lingo:settings-v1", JSON.stringify({ tasks: {}, practiceSubjects: 42, practiceScene: "unknown" }));
    expect(loadSettings()).toMatchObject({ practiceSubjects: "", practiceScene: "" });
  });

  it("normalizes stored fields without dropping legacy records or unknown intent ids", () => {
    expect(sanitizeKeywords(rawKeywords)).toEqual(cleanKeywords);
    const [old, current, foreign] = sanitizeTopics([
      legacyTopic, { ...legacyTopic, intent: "comparison", keywords: rawKeywords, scene: "travel" },
      { ...legacyTopic, intent: "foreign-id", scene: "foreign-scene" },
    ]);
    expect(old).toMatchObject({ intent: "", scene: "", keywords: [], updatedAt: createdAt });
    expect(current).toMatchObject({ intent: "comparison", scene: "travel", keywords: cleanKeywords });
    expect(foreign).toMatchObject({ intent: "", scene: "", keywords: [] });
    const [oldAttempt, currentAttempt, foreignAttempt] = sanitizeAttempts([
      legacyAttempt,
      { ...legacyAttempt, usedKeywordHint: true, peekedPrevious: true, retryKeywords: rawKeywords, retryUsedKeywordHint: true, intentAchieved: "partial", retryIntentAchieved: "yes" },
      { ...legacyAttempt, intentAchieved: "invalid", retryIntentAchieved: false },
    ]);
    expect(oldAttempt).toMatchObject({ usedKeywordHint: false, peekedPrevious: false, retryKeywords: [], retryUsedKeywordHint: false, intentAchieved: "", retryIntentAchieved: "" });
    expect(currentAttempt).toMatchObject({ usedKeywordHint: true, peekedPrevious: true, retryKeywords: cleanKeywords, retryUsedKeywordHint: true, intentAchieved: "partial", retryIntentAchieved: "yes" });
    expect(foreignAttempt).toMatchObject({ intentAchieved: "", retryIntentAchieved: "" });
    expect(sanitizeTopics([{ ...legacyTopic, keywords: "not an array" }, { ...legacyTopic, intent: 1 }])).toEqual([]);
    expect(sanitizeAttempts([{ ...legacyAttempt, peekedPrevious: "true" }, { ...legacyAttempt, retryUsedKeywordHint: null }])).toEqual([]);
  });

  it("validates achievement judgments in main and retry feedback", () => {
    for (const value of ["yes", "partial", "no", "", undefined, "YES", "invalid", 1, null, {}]) {
      const expected = value === "yes" || value === "partial" || value === "no" ? value : "";
      const response = JSON.stringify({ corrected: "Trains are cheaper.", intentAchieved: value });
      expect(parseFeedback(response).intentAchieved).toBe(expected);
      expect(parseRetryFeedback(response).intentAchieved).toBe(expected);
    }
  });

  it("stores the topic scene and both judgments, and invalidates a retry judgment when its answer changes", () => {
    const topic = addTopic({ title: "Research", prompt: "Explain your research.", custom: true, scene: "presentation" });
    expect(loadTopics()[0].scene).toBe("presentation");
    const attempt = addAttempt({ topicId: topic.id, round: 1, original: "My research is about routing.", intentAchieved: "partial" });
    updateAttempt(attempt.id, { retryAnswer: "Routing chooses a path.", retryIntentAchieved: "yes" });
    expect(loadAttempts()[0]).toMatchObject({ intentAchieved: "partial", retryIntentAchieved: "yes" });
    updateAttempt(attempt.id, { retryAnswer: "Routing chooses a path." });
    expect(loadAttempts()[0].retryIntentAchieved).toBe("yes");
    updateAttempt(attempt.id, { retryAnswer: "Routing." });
    expect(loadAttempts()[0]).toMatchObject({ intentAchieved: "partial", retryIntentAchieved: "" });
    updateAttempt(attempt.id, { original: "A different answer." });
    expect(loadAttempts()[0].intentAchieved).toBe("");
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
    expect(messages[0].content).toContain("Prefer everyday, personal, or opinion topics");
    expect(messages[0].content).not.toContain("learner's familiar areas");
    expect(messages[0].content).not.toContain("Frame the prompt as a communicative task in this scene");
    expect(JSON.parse(messages[1].content as string)).not.toHaveProperty("subjects");
    expect(JSON.parse(messages[1].content as string)).not.toHaveProperty("scene");
  });

  it("draws on familiar subjects, frames the scene, and gives the one-off request priority", async () => {
    const subjects = "cooking, soccer, music";
    chat.mockResolvedValueOnce(JSON.stringify({ title: "cooking", prompt: "In your talk, explain cooking to the audience." }));
    await requestTopicSuggestion({ ...params, recentTitles: ["Routing"], subjects, scene: "presentation", topicRequest: "Explain a mechanism" });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain(subjects);
    expect(messages[0].content).toContain("Rotate among these areas, avoiding repeats in recentTitles.");
    expect(messages[0].content).toContain("Test expression, not new knowledge");
    expect(messages[0].content).toContain(scenePromptGuidance("presentation"));
    expect(messages[0].content).toContain("Frame the prompt as a communicative task in this scene");
    expect(messages[0].content).toContain("it takes priority over familiar subjects");
    expect(messages[0].content).not.toContain("Prefer everyday, personal, or opinion topics");
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ subjects, scene: "presentation", topicRequest: "Explain a mechanism" });
  });

  it("supports subjects and scenes independently", async () => {
    chat.mockResolvedValue(JSON.stringify({ title: "Research", prompt: "Explain your research." }));
    await requestTopicSuggestion({ ...params, recentTitles: [], subjects: "cooking" });
    await requestTopicSuggestion({ ...params, recentTitles: [], subjects: "  ", scene: "interview" });
    const subjectOnly = chat.mock.calls[0][1][0].content;
    expect(subjectOnly).toContain("cooking");
    expect(subjectOnly).not.toContain("Frame the prompt as a communicative task in this scene");
    const sceneOnly = chat.mock.calls[1][1][0].content;
    expect(sceneOnly).toContain(scenePromptGuidance("interview"));
    expect(sceneOnly).not.toContain("learner's familiar areas");
    expect(sceneOnly).not.toContain("Prefer everyday, personal, or opinion topics");
  });

  it("plans the shared fan-out theme from familiar subjects and omits optional guidance when unspecified", async () => {
    const planParams = { connection, nativeLanguage: "Japanese", candidateLanguages: ["English", "French"], recentTitlesByLanguage: {} };
    chat.mockResolvedValue(JSON.stringify({ theme: "cooking", targets: ["English", "French"] }));
    await planTopicFanOut({ ...planParams, subjects: "cooking, soccer", scene: "meeting", topicRequest: "Routing" });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain("Choose the shared theme from the learner's familiar areas");
    expect(messages[0].content).toContain("cooking, soccer");
    expect(messages[0].content).toContain(scenePromptGuidance("meeting"));
    expect(messages[0].content).toContain("takes priority over familiar subjects");
    await planTopicFanOut({ ...planParams, subjects: "  ", scene: "" });
    expect(chat.mock.calls[1][1][0].content).not.toContain("learner's familiar areas");
    expect(chat.mock.calls[1][1][0].content).not.toContain("supports practice in this scene");
  });

  it("requests transfer on a different subject, infers a missing intent and retains reading aids", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({
      corrected: "火车更便宜。", correctedReading: "Huǒchē gèng piányi.", retryPrompt: "比较自行车和公交车。",
      retryPromptReading: "Bǐjiào zìxíngchē hé gōngjiāochē.", intent: "comparison", retryKeywords: ["价格", "速度"], intentAchieved: "yes",
    }));
    const feedback = await requestFeedback({ ...params, targetLanguage: "Chinese (Simplified)", topicPrompt: "比较火车和汽车。", userText: "火车便宜。", intent: "", scene: "presentation" });
    const messages = chat.mock.calls[0][1];
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ intent: "" });
    expect(messages[0].content).toContain("SAME communicative intent on a DIFFERENT");
    expect(messages[0].content).toContain("infer the topic's main communicative intent");
    expect(messages[0].content).toContain('"retryKeywords"');
    expect(messages[0].content).toContain('"retryPromptReading"');
    expect(messages[0].content).toContain("ORIGINAL answer (not the correction)");
    expect(messages[0].content).toContain('Grammar errors alone do not make it "no"');
    expect(messages[0].content).toContain('"intentAchieved"');
    expect(messages[0].content).toContain(scenePromptGuidance("presentation"));
    expect(feedback).toMatchObject({ intent: "comparison", retryKeywords: ["价格", "速度"], intentAchieved: "yes" });
  });

  it("sends the intent when checking the retry and asks for communicative-goal feedback", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({ corrected: "Buses are faster.", reasons: "Explanation", intentAchieved: "partial" }));
    const result = await requestRetryFeedback({ ...params, topicPrompt: legacyTopic.prompt, retryPrompt: legacyAttempt.retryPrompt, retryAnswer: "Bus faster", intent: "comparison", scene: "travel" });
    const messages = chat.mock.calls[0][1];
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ intent: "comparison" });
    expect(messages[0].content).toContain('In "reasons", also briefly note if the answer did not actually accomplish the given communicative intent');
    expect(messages[0].content).toContain("Judge the retry answer against the retryPrompt, not the initial topic.");
    expect(messages[0].content).toContain("ORIGINAL answer (not the correction)");
    expect(messages[0].content).toContain(scenePromptGuidance("travel"));
    expect(result.intentAchieved).toBe("partial");
  });

  it("omits scene correction guidance when the topic is general", async () => {
    chat.mockResolvedValue(JSON.stringify({ corrected: "Trains are cheaper." }));
    await requestFeedback({ ...params, topicPrompt: legacyTopic.prompt, userText: "Train cheap", intent: "comparison", scene: "" });
    await requestRetryFeedback({ ...params, topicPrompt: legacyTopic.prompt, retryPrompt: legacyAttempt.retryPrompt, retryAnswer: "Bus faster", intent: "comparison", scene: "" });
    for (const call of chat.mock.calls) {
      expect(call[1][0].content).not.toContain("appropriate to this scene");
      expect(call[1][0].content).toContain('"intentAchieved"');
    }
  });
});
