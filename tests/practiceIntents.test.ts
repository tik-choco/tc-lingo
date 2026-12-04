import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyMessages } from "../src/i18n/history";
import { practiceMessages } from "../src/i18n/practice";
import { settingsMessages } from "../src/i18n/settings";
import { INTENTS, intentLabelKey, intentPromptList, isIntent, isPracticeScene, isPracticeTaskKind, PRACTICE_SCENES, sanitizeKeywords, sceneLabelKey, scenePromptGuidance } from "../src/lib/intents";
import { t } from "../src/i18n";
import { planTopicFanOut, requestFeedback, requestRetryFeedback, requestTopicSuggestion } from "../src/lib/llm";
import type { LlmConnection } from "../src/lib/llmConnection";
import { requestNetworkChat } from "../src/lib/network";
import { parseFeedback, parseRetryFeedback, parseTopicSuggestion } from "../src/lib/parse";
import { loadSettings, saveSettings } from "../src/lib/settings";
import { addAttempt, addTopic, attemptsForTopic, isNextDayRetryReady, loadAttempts, loadTopics, nextRoundFor, sanitizeAttempts, sanitizeTopics, updateAttempt, updateTopic } from "../src/lib/topics";

vi.mock("../src/lib/network", () => ({ requestNetworkChat: vi.fn() }));

const createdAt = "2026-11-14T12:00:00.000Z";
const legacyTopic = { id: "topic", title: "Travel", prompt: "Compare trains and cars.", custom: true, createdAt };
const legacyAttempt = {
  id: "attempt", topicId: "topic", round: 1, createdAt, original: "Trains are cheaper.", corrected: "Trains are cheaper.",
  reasons: "", retryPrompt: "Compare buses and bicycles.", retryAnswer: "",
};
const rawKeywords = ["  cost ", "", null, " ", "speed", 7, "comfort", "distance", "route", "frequency", "extra"];
const cleanKeywords = ["cost", "speed", "comfort", "distance", "route", "frequency"];
const sourceText = "The school fair opens at ten on Saturday. Students will sell homemade snacks to raise money for new library books. Families can also join games on the playground. The posters for the fair are blue, and volunteers will arrive half an hour early to set up the tables.";
const sourceTranslation = "学校のお祭りは土曜日の10時に始まります。生徒は手作りのお菓子を売って、図書館の新しい本の購入資金を集めます。家族は校庭でゲームにも参加できます。ポスターは青色で、ボランティアは30分前に来て机を準備します。";
const condensePrompt = "Summarize the paragraph in 2-4 slide bullet points.";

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

describe("next-day retry readiness", () => {
  const today = new Date(2026, 10, 15).getTime();
  const yesterday = new Date(today - 1).toISOString();

  it.each([
    { round: 1, createdAt: yesterday, ready: false },
    { round: 2, createdAt: new Date(today).toISOString(), ready: false },
    { round: 2, createdAt: yesterday, ready: true },
    { round: 3, createdAt: yesterday, ready: false },
  ] as const)("returns $ready for round $round at $createdAt", ({ round, createdAt, ready }) => {
    expect(isNextDayRetryReady({ round, createdAt }, today)).toBe(ready);
  });
});

describe("communicative intents and keyword hints", () => {
  it("has thirteen unique ids with translated labels in each locale", () => {
    expect(new Set(INTENTS).size).toBe(13);
    expect(intentPromptList()).toContain("summarize (summarize/condense information into key points)");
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

  it("has seven scene IDs including general and translated scene/result labels", () => {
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
    for (const messages of Object.values(historyMessages)) {
      for (const key of ["history-achievement-yes", "history-achievement-partial", "history-achievement-no"] as const) {
        expect(messages[key]).toBeTruthy();
      }
    }
  });

  it("ignores removed device-local practice preferences, including malformed legacy values", () => {
    const defaults = loadSettings();
    const legacyKeys = ["Subjects", "Scene", "TaskKind"].map((suffix) => "practice" + suffix);
    for (const values of [["cooking", "meeting", "condense"], [42, null, {}]]) {
      const legacy = Object.fromEntries(legacyKeys.map((key, index) => [key, values[index]]));
      localStorage.setItem("tc-lingo:settings-v1", JSON.stringify({ ...defaults, ...legacy }));
      expect(loadSettings()).toEqual(defaults);
      saveSettings(loadSettings());
      expect(JSON.parse(localStorage.getItem("tc-lingo:settings-v1")!)).toEqual(defaults);
    }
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
    const topic = addTopic({ title: "Cooking", prompt: "Explain your favorite recipe.", custom: true, scene: "presentation" });
    expect(loadTopics()[0].scene).toBe("presentation");
    const attempt = addAttempt({ topicId: topic.id, round: 1, original: "My favorite recipe is soup.", intentAchieved: "partial" });
    updateAttempt(attempt.id, { retryAnswer: "Make a salad with fresh vegetables.", retryIntentAchieved: "yes" });
    expect(loadAttempts()[0]).toMatchObject({ intentAchieved: "partial", retryIntentAchieved: "yes" });
    updateAttempt(attempt.id, { retryAnswer: "Make a salad with fresh vegetables." });
    expect(loadAttempts()[0].retryIntentAchieved).toBe("yes");
    updateAttempt(attempt.id, { retryAnswer: "Salad." });
    expect(loadAttempts()[0]).toMatchObject({ intentAchieved: "partial", retryIntentAchieved: "" });
    updateAttempt(attempt.id, { original: "A different answer." });
    expect(loadAttempts()[0].intentAchieved).toBe("");
  });

  it("sanitizes LLM hints using the same rules and defaults missing fields", () => {
    const topic = { title: "Travel", prompt: "Compare trains and cars." };
    expect(parseTopicSuggestion(JSON.stringify({ ...topic, intent: "comparison", keywords: rawKeywords }), "explain"))
      .toMatchObject({ intent: "comparison", keywords: cleanKeywords });
    expect(parseTopicSuggestion(JSON.stringify(topic), "explain")).toMatchObject({ intent: "", keywords: [] });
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

describe("condense practice topics", () => {
  it("validates task kind IDs", () => {
    expect(isPracticeTaskKind("explain")).toBe(true);
    expect(isPracticeTaskKind("condense")).toBe(true);
    for (const value of ["", "unknown", undefined, 1]) expect(isPracticeTaskKind(value)).toBe(false);
  });

  it("translates the condense UI in all four locales", () => {
    for (const bundle of [practiceMessages, historyMessages, settingsMessages]) {
      const keySets = Object.values(bundle).map((messages) => Object.keys(messages).sort());
      for (const keys of keySets) expect(keys).toEqual(keySets[0]);
    }
    expect(Object.keys(practiceMessages)).toHaveLength(4);
    for (const messages of Object.values(practiceMessages)) {
      for (const key of ["practice-intent-summarize", "practice-kind-condense", "practice-source-heading", "practice-speak-source", "practice-condense-placeholder", "practice-mode-label", "practice-mode-explain", "practice-mode-condense", "practice-mode-condense-hint", "practice-custom-source-label", "practice-custom-source-placeholder", "practice-condense-default-prompt"] as const) {
        expect(messages[key]).toBeTruthy();
        expect(messages[key].match(/\{[^}]+\}/g)).toBeNull();
      }
      expect(messages["practice-condense-placeholder"].split("\n")).toHaveLength(2);
    }
    for (const messages of Object.values(historyMessages)) expect(messages["history-source-heading"]).toBeTruthy();
  });

  it("backfills legacy and invalid kinds, requires nonblank material, and hides keyword hints", () => {
    const [legacy, invalid, missing, blank, explain, condense, untranslated] = sanitizeTopics([
      legacyTopic,
      { ...legacyTopic, kind: "unknown", sourceText },
      { ...legacyTopic, kind: "condense" },
      { ...legacyTopic, kind: "condense", sourceText: "  \n " },
      { ...legacyTopic, kind: "explain", sourceText, sourceTranslation },
      { ...legacyTopic, kind: "condense", sourceText: " " + sourceText + " ", sourceTranslation, keywords: ["fair"] },
      { ...legacyTopic, kind: "condense", sourceText },
    ]);
    for (const topic of [legacy, invalid, missing, blank, explain]) {
      expect(topic).toMatchObject({ kind: "explain", sourceText: "", sourceTranslation: "" });
    }
    expect(condense).toMatchObject({ kind: "condense", intent: "summarize", sourceText, sourceTranslation, keywords: [] });
    expect(untranslated).toMatchObject({ kind: "condense", sourceText, sourceTranslation: "" });
    expect(sanitizeTopics([{ ...legacyTopic, kind: 1 }, { ...legacyTopic, sourceText: null }, { ...legacyTopic, sourceTranslation: {} }])).toEqual([]);
  });

  it("persists the source across three same-topic rounds, with custom topics defaulting to explain", () => {
    const topic = addTopic({ title: "School fair", prompt: condensePrompt, custom: false, scene: "presentation", kind: "condense", sourceText, sourceTranslation, keywords: ["fair"] });
    const custom = addTopic({ title: "Cooking", prompt: "Describe a recipe.", custom: true });
    expect(custom).toMatchObject({ scene: "", kind: "explain", sourceText: "", sourceTranslation: "" });
    for (const round of [1, 2, 3] as const) {
      expect(nextRoundFor(topic.id)).toBe(round);
      addAttempt({ topicId: topic.id, round, original: "- Saturday fair\n- Library fundraiser" });
      expect(loadTopics().find((item) => item.id === topic.id)).toEqual(topic);
    }
    expect(topic).toMatchObject({ kind: "condense", intent: "summarize", sourceText, sourceTranslation, keywords: [] });
    expect(nextRoundFor(topic.id)).toBeNull();
    expect(attemptsForTopic(topic.id)).toHaveLength(3);
    updateTopic(topic.id, { intent: "description", keywords: ["fair"] });
    expect(loadTopics().find((item) => item.id === topic.id)).toMatchObject({ intent: "summarize", keywords: [], sourceText });
  });

  it("stores a custom condense topic with the localized instruction and pasted source", () => {
    const prompt = t("practice-condense-default-prompt");
    const topic = addTopic({ title: "School fair", prompt, custom: true, kind: "condense", sourceText: ` ${sourceText} `, sourceTranslation: "", intent: "summarize", language: "English" });
    expect(prompt).not.toBe("");
    expect(topic).toMatchObject({ kind: "condense", intent: "summarize", keywords: [], sourceText, sourceTranslation: "", prompt, custom: true, language: "English" });
    expect(loadTopics()).toEqual([topic]);
  });

  it("honors the requested kind, validates scene, and requires a condense source", () => {
    const response = { title: "School fair", prompt: condensePrompt, scene: "presentation", sourceText, sourceTranslation, intent: "description", keywords: ["fair"] };
    expect(parseTopicSuggestion(JSON.stringify(response), "condense"))
      .toMatchObject({ kind: "condense", scene: "presentation", sourceText, sourceTranslation, intent: "summarize", keywords: [] });
    expect(parseTopicSuggestion(JSON.stringify({ ...response, kind: "explain", scene: "unknown", sourceTranslation: undefined }), "condense"))
      .toMatchObject({ kind: "condense", scene: "", sourceText, sourceTranslation: "" });
    for (const scene of PRACTICE_SCENES) {
      expect(parseTopicSuggestion(JSON.stringify({ ...response, kind: "condense", scene }), "explain"))
        .toMatchObject({ kind: "explain", scene, sourceText: "", sourceTranslation: "", intent: "description", keywords: ["fair"] });
    }
    for (const invalid of [undefined, "", "unknown", null, 1]) {
      expect(parseTopicSuggestion(JSON.stringify({ ...response, kind: invalid, scene: invalid }), "explain"))
        .toMatchObject({ kind: "explain", scene: "", sourceText: "", sourceTranslation: "" });
    }
    for (const missing of [undefined, "", "  ", null, 1]) {
      expect(() => parseTopicSuggestion(JSON.stringify({ ...response, kind: "explain", sourceText: missing }), "condense"))
        .toThrow(t("error-missing-topic"));
    }
    expect(() => parseTopicSuggestion("null", "explain")).toThrow(t("error-missing-topic"));
  });
});

describe("practice LLM requests", () => {
  it.each(["", "   ", "test-key"])("uses the selected HTTP models with API key %j", async (apiKey) => {
    const baseUrl = "https://example.test/v1";
    const topic = { title: "Travel", prompt: "Compare trains and cars." };
    const feedback = { corrected: "Trains are cheaper." };
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const { model } = JSON.parse(String(init.body));
      expect(url).toBe(`${baseUrl}/chat/completions`);
      expect(new Headers(init.headers).get("Authorization")).toBe(apiKey.trim() ? `Bearer ${apiKey}` : null);
      const result = model === "topic-model" ? topic : feedback;
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const apiConnection = (model: string): LlmConnection => ({
      kind: "api", target: { providerId: "http", label: "HTTP", baseUrl, apiKey, model },
    });
    const languages = { targetLanguage: "English", nativeLanguage: "Japanese" };

    await expect(requestTopicSuggestion({
      ...languages, connection: apiConnection("topic-model"), kind: "explain", recentTitles: [],
    })).resolves.toMatchObject(topic);
    await expect(requestFeedback({
      ...languages, connection: apiConnection("feedback-model"), topicPrompt: topic.prompt,
      userText: "Train cheap", intent: "comparison", scene: "",
    })).resolves.toMatchObject(feedback);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).model))
      .toEqual(["topic-model", "feedback-model"]);
  });

  const connection: LlmConnection = { kind: "network", roomId: "test-room", model: "test-model", reasoningEffort: "none" };
  const params = { connection, targetLanguage: "English", nativeLanguage: "Japanese" };
  const chat = vi.mocked(requestNetworkChat);

  it("keeps the original explain feedback messages byte-for-byte", async () => {
    chat.mockResolvedValue(JSON.stringify({ corrected: "I make soup." }));
    await requestFeedback({ ...params, kind: "explain", sourceText: "", topicPrompt: "Describe a favorite recipe.", userText: "I make soup.", intent: "procedure", scene: "meeting" });
    await requestRetryFeedback({ ...params, kind: "explain", sourceText: "", topicPrompt: "Describe a favorite recipe.", retryPrompt: "Describe a favorite snack.", retryAnswer: "I make toast.", intent: "procedure", scene: "meeting" });
    expect(chat.mock.calls.map((call) => call[1])).toMatchInlineSnapshot(`
      [
        [
          {
            "content": "You are TC Lingo's writing/speaking coach. The learner is producing output in English; explanations must be written in Japanese. Given a topic prompt and the learner's attempt, correct their text naturally (fix grammar, word choice, and unnatural phrasing while preserving their intended meaning), and explain the key reasons for each correction in Japanese (concise, bullet-like sentences). If the given intent is empty, infer the topic's main communicative intent from this fixed list: definition (define a term/concept), description (describe a thing/place/person), experience (recount a past experience), opinion (state and support an opinion), cause (explain causes/reasons/effects), comparison (compare/contrast), procedure (explain steps/how to do), mechanism (explain how something works), limitation (explain a problem/limitation/drawback), proposal (propose a solution/idea), request (ask for or politely request something), plan (describe future plans/intentions); otherwise echo the given intent unchanged. Judge whether the learner's ORIGINAL answer (not the correction) accomplishes the communicative intent for the task: "yes" if it clearly accomplishes it, "partial" if attempted but incomplete or unclear, "no" if it does not. Grammar errors alone do not make it "no"; missing the communicative function does. "partial" covers any on-task attempt at the right function that falls short — for example only one side of a comparison, an opinion without a reason, a goal without a specific solution or benefit, a single vague step, or a problem named but not explained. Reserve "no" for answers that perform a different communicative function, are off-topic, answer a different question, or are only a word or a copy of the prompt. Use "" only if no intent can be judged. If you discuss the judgment in "reasons", write it in Japanese. Write one short follow-up question in English asking the learner to perform the SAME communicative intent on a DIFFERENT, related-but-new subject or scenario (not the original topic), answerable in 1-3 sentences, so they reuse the corrected patterns in a new context. Use a familiar subject or supply enough context that no new specialist knowledge is required. Keep the corrected text and the retry prompt appropriate to this scene: Meeting: use concise, collaborative, semi-formal language. Return only JSON with exactly these keys: "corrected" (the corrected English text), "correctedTranslation" (a Japanese translation of "corrected", for a learner who can't read it unaided), "reasons" (explanation in Japanese), "intent" (the given or inferred intent id from the fixed list), "intentAchieved" ("yes", "partial", "no", or ""), "retryPrompt" (a short follow-up prompt in English), "retryPromptTranslation" (a Japanese translation of "retryPrompt", for a learner who can't read it unaided), "retryKeywords" (an array of 2-4 short English keywords or short fact phrases for the new subject, never a full model sentence). Do not restate the original text.",
            "role": "system",
          },
          {
            "content": "{"topicPrompt":"Describe a favorite recipe.","intent":"procedure","scene":"meeting","learnerText":"I make soup."}",
            "role": "user",
          },
        ],
        [
          {
            "content": "You are TC Lingo's writing/speaking coach. The learner is producing output in English; explanations must be written in Japanese. They already got feedback on an initial attempt at the topic prompt, and are now answering a short follow-up question (retryPrompt) meant to let them retry using the corrected pattern. Given the topic prompt, the follow-up question, and the learner's answer to it, correct their answer naturally (fix grammar, word choice, and unnatural phrasing while preserving their intended meaning) and explain the key reasons for each correction in Japanese (concise, bullet-like sentences). In "reasons", also briefly note if the answer did not actually accomplish the given communicative intent; if intent is empty, infer the intended communicative goal from the follow-up question. Judge the retry answer against the retryPrompt, not the initial topic. Judge whether the learner's ORIGINAL answer (not the correction) accomplishes the communicative intent for the task: "yes" if it clearly accomplishes it, "partial" if attempted but incomplete or unclear, "no" if it does not. Grammar errors alone do not make it "no"; missing the communicative function does. "partial" covers any on-task attempt at the right function that falls short — for example only one side of a comparison, an opinion without a reason, a goal without a specific solution or benefit, a single vague step, or a problem named but not explained. Reserve "no" for answers that perform a different communicative function, are off-topic, answer a different question, or are only a word or a copy of the prompt. Use "" only if no intent can be judged. Keep all reasons in Japanese. Keep the corrected text appropriate to this scene: Meeting: use concise, collaborative, semi-formal language. Return only JSON with exactly these keys: "corrected" (the corrected English text), "correctedTranslation" (a Japanese translation of "corrected", for a learner who can't read it unaided), "reasons" (explanation in Japanese), "intentAchieved" ("yes", "partial", "no", or ""). Do not restate the original answer.",
            "role": "system",
          },
          {
            "content": "{"topicPrompt":"Describe a favorite recipe.","intent":"procedure","scene":"meeting","retryPrompt":"Describe a favorite snack.","retryAnswer":"I make toast."}",
            "role": "user",
          },
        ],
      ]
    `);
  });

  it("generates everyday explain topics without a scene when the request is empty", async () => {
    chat.mockResolvedValueOnce(JSON.stringify({ title: "Travel", prompt: legacyTopic.prompt, scene: "", intent: "comparison", keywords: ["cost", "speed"] }));
    expect(await requestTopicSuggestion({ ...params, kind: "explain", recentTitles: ["Daily life"], levelHint: "LEVEL_HINT" }))
      .toMatchObject({ kind: "explain", scene: "", intent: "comparison", keywords: ["cost", "speed"] });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain(intentPromptList("explain"));
    expect(messages[0].content).toContain("Vary the communicative intents suggested by recentTitles");
    expect(messages[0].content).toContain("LEVEL_HINT");
    expect(messages[0].content).toContain('The learner selected the "explain" task kind; follow it regardless of topicRequest.');
    expect(messages[0].content).toContain('When topicRequest is empty, use "scene": ""; prefer everyday, personal, or opinion topics');
    expect(messages[0].content).not.toContain("self-contained source paragraph");
    expect(messages[0].content).not.toContain('"kind"');
    expect(JSON.parse(messages[1].content as string)).toEqual({ recentTitles: ["Daily life"], reviewWords: [], topicRequest: "" });
  });

  it("uses the selected kind, infers scene from the topic request and prioritizes its subject over the theme", async () => {
    const topicRequest = "Give an opinion about the school fair in a meeting";
    chat.mockResolvedValueOnce(JSON.stringify({ title: "School fair", prompt: "Share your opinion.", kind: "condense", scene: "meeting" }));
    expect(await requestTopicSuggestion({ ...params, kind: "explain", recentTitles: ["Cooking"], theme: "Food", topicRequest, reviewWords: ["soup"] }))
      .toMatchObject({ kind: "explain", scene: "meeting" });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain('Infer "scene" from topicRequest, which can be written in any language.');
    expect(messages[0].content).not.toMatch(/Infer both|Infer "kind"|Set "kind"|when the learner asks for summarizing/);
    expect(messages[0].content).toContain('only when topicRequest clearly implies that scene; otherwise use "".');
    expect(messages[0].content).toContain("taking priority over the shared theme and avoiding repeats");
    expect(messages[0].content).toContain("Test expression, not new knowledge");
    expect(messages[0].content).toContain("Food");
    expect(messages[0].content).toContain("include a sentence in prompt nudging the learner to try using them");
    for (const scene of PRACTICE_SCENES.filter(Boolean)) expect(messages[0].content).toContain(`"${scene}": ${scenePromptGuidance(scene)}`);
    expect(JSON.parse(messages[1].content as string)).toEqual({ recentTitles: ["Cooking"], topicRequest, reviewWords: ["soup"] });
  });

  it("plans a shared fan-out theme and passes the original request to each language worker", async () => {
    const planParams = { connection, nativeLanguage: "Japanese", candidateLanguages: ["English", "French"], recentTitlesByLanguage: {} };
    const topicRequest = "School fair announcement";
    chat.mockResolvedValueOnce(JSON.stringify({ theme: "School fair", targets: ["English", "French"] }));
    const plan = await planTopicFanOut({ ...planParams, topicRequest });
    expect(plan).toEqual({ theme: "School fair", targets: ["English", "French"] });
    const messages = chat.mock.calls[0][1];
    expect(messages[0].content).toContain("Build the shared theme around this request");
    expect(messages[0].content).toContain("use the learner's selected task kind and infer the scene");
    expect(messages[0].content).not.toContain("infer task kind");
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ topicRequest });
    for (const targetLanguage of plan.targets) {
      chat.mockResolvedValueOnce(JSON.stringify({ title: "School fair", prompt: condensePrompt, sourceText, scene: "" }));
      expect(await requestTopicSuggestion({ ...params, kind: "condense", targetLanguage, recentTitles: [], theme: plan.theme, topicRequest }))
        .toMatchObject({ kind: "condense", scene: "", intent: "summarize" });
      expect(JSON.parse(chat.mock.lastCall![1][1].content as string)).toEqual({ recentTitles: [], reviewWords: [], topicRequest });
    }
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

  it("generates a self-contained paragraph and scene-specific bullet instructions without keywords", async () => {
    for (const [scene, format] of [
      ["presentation", "slide bullet points"],
      ["meeting", "meeting-note bullet points"],
      ["business-writing", "summary bullet points for a message"],
      ["travel", "key-point bullet notes"],
      ["", "key-point bullet notes"],
    ] as const) {
      const topicRequest = scene ? `School event ${scene}` : "";
      chat.mockResolvedValueOnce(JSON.stringify({ title: "School fair", prompt: condensePrompt, sourceText, sourceTranslation, scene, keywords: ["fair"] }));
      const result = await requestTopicSuggestion({ ...params, kind: "condense", recentTitles: ["School concert"], topicRequest, levelHint: " LEVEL_HINT" });
      expect(result).toMatchObject({ kind: "condense", scene, intent: "summarize", sourceText, sourceTranslation, keywords: [] });
      const messages = chat.mock.lastCall![1];
      expect(messages[0].content).toContain("50-90 words, shorter for low levels and a bit longer for advanced learners");
      expect(messages[0].content).toContain("natural explanatory prose, not bullets");
      expect(messages[0].content).toContain("2-4 key points plus some less important detail");
      expect(messages[0].content).toContain("LEVEL_HINT");
      expect(messages[0].content).toContain(`2-4 concise ${format}`);
      expect(messages[0].content).toContain('Set intent to "summarize" and keywords to [].');
      expect(messages[0].content).toContain('"sourceText" (the paragraph in English)');
      expect(messages[0].content).toContain('"sourceTranslation" (a Japanese translation');
      expect(messages[0].content).toContain('The learner selected the "condense" task kind; follow it regardless of topicRequest.');
      expect(messages[0].content).toContain('Infer "scene" from topicRequest');
      expect(messages[0].content).not.toContain('"kind"');
      expect(messages[0].content).not.toContain(intentPromptList("explain"));
      expect(JSON.parse(messages[1].content as string)).toMatchObject({ topicRequest });
    }
    chat.mockResolvedValueOnce(JSON.stringify({ title: "School fair", prompt: condensePrompt, kind: "explain", scene: "presentation" }));
    await expect(requestTopicSuggestion({ ...params, kind: "condense", recentTitles: [], topicRequest: "School presentation" }))
      .rejects.toThrow(t("error-missing-topic"));
  });

  it("corrects the bullets against the source and generates a different paragraph for transfer", async () => {
    const retryPrompt = "The bakery will open early next Monday. Customers can buy fresh bread before work, and orders placed online will be ready at the counter. The shop has also added a new sign.\nSummarize this in 2-3 slide bullet points.";
    const learnerText = "- Fair opens Saturday\n- Blue posters";
    const corrected = "- Saturday, 10 a.m. opening\n- Snack sale for library books\n- Playground games for families";
    chat.mockResolvedValueOnce(JSON.stringify({ corrected, retryPrompt, reasons: "要点を補いましょう。", intentAchieved: "partial", retryKeywords: ["bread"] }));
    const result = await requestFeedback({ ...params, topicPrompt: condensePrompt, userText: learnerText, intent: "summarize", scene: "presentation", kind: "condense", sourceText });
    expect(result).toMatchObject({ corrected, retryPrompt, intent: "summarize", intentAchieved: "partial", retryKeywords: [] });
    const messages = chat.mock.calls[0][1];
    expect(JSON.parse(messages[1].content as string)).toMatchObject({ sourceText, learnerText, kind: "condense", intent: "summarize" });
    expect(messages[0].content).toContain('one bullet per line starting with "- "');
    expect(messages[0].content).toContain("2-4 improved bullets");
    expect(messages[0].content).toContain("different, familiar subject");
    expect(messages[0].content).toContain("NEW self-contained short prose paragraph (30-50 words)");
    expect(messages[0].content).toContain("2-3 slide bullet points");
    expect(messages[0].content).toContain('"retryKeywords" (an empty array [])');

    const retryAnswer = "- Early Monday opening\n- Fresh bread and online pickup";
    chat.mockResolvedValueOnce(JSON.stringify({ corrected: retryAnswer, intentAchieved: "yes" }));
    expect(await requestRetryFeedback({ ...params, topicPrompt: condensePrompt, retryPrompt, retryAnswer, intent: "summarize", scene: "presentation", kind: "condense", sourceText }))
      .toMatchObject({ corrected: retryAnswer, intentAchieved: "yes" });
    const retryMessages = chat.mock.calls[1][1];
    expect(JSON.parse(retryMessages[1].content as string)).toMatchObject({ sourceText, retryPrompt, retryAnswer, kind: "condense" });
    expect(retryMessages[0].content).toContain("Judge the retry answer against the paragraph inside retryPrompt, not the initial topic or its sourceText.");
    expect(retryMessages[0].content).toContain("2-3 improved bullets");
    for (const systemPrompt of [messages[0].content, retryMessages[0].content]) {
      for (const phrase of [
        "missing or distorted key information", "unnecessary detail kept", "noun-phrase and parallel structure",
        "concision", "register for the scene", "grammar", 'explain the feedback in Japanese',
        '"yes" if every key point is present and accurate',
        '"partial" if a key point is missing or distorted',
        '"no" if the answer does not summarize this source',
      ]) expect(systemPrompt).toContain(phrase);
    }
  });
});
