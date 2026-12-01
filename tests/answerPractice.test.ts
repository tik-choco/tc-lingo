import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../src/i18n";
import { talkMessages } from "../src/i18n/talk";
import {
  answerPracticeQuestions, conveyedFactIds, parseAnswerDebrief, parseAnswerReply, parseAnswerStart,
  requestAnswerDebrief, requestAnswerReply, requestAnswerStart, shouldFinishAnswerPractice, summarizeAnswerPractice,
} from "../src/lib/answerPractice";
import { newTurn, sanitizeConversations } from "../src/lib/conversation";
import { setLevelOverride } from "../src/lib/level";
import { requestNetworkChat } from "../src/lib/network";
import type { LlmConnection } from "../src/lib/llmConnection";

vi.mock("../src/lib/network", () => ({ requestNetworkChat: vi.fn() }));

const facts = [
  { id: "f1", label: "宿泊日数", detail: "2泊" },
  { id: "f2", label: "人数", detail: "2人" },
  { id: "f3", label: "朝食", detail: "朝食を希望する" },
];
const start = {
  title: " ホテル ", scenario: "ホテルの受付係と宿泊客。", mission: "宿泊の希望を伝えよう。",
  opening: "How many nights are you staying?", openingTranslation: "何泊されますか？", facts,
};
const createdAt = "2026-11-19T00:00:00.000Z";
const legacyTurn = { id: "opening", role: "assistant", text: start.opening, corrected: "", reasons: "" };
const legacySession = { id: "hotel", language: "English", title: "Hotel", scenario: start.scenario, createdAt, endedAt: "", turns: [legacyTurn] };
const connection: LlmConnection = { kind: "network", roomId: "test-room", model: "test-model", reasoningEffort: "none" };
const params = { connection, targetLanguage: "English", nativeLanguage: "Japanese" };
const chat = vi.mocked(requestNetworkChat);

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

it("backfills new answer fields on a legacy session without changing its revision or existing data", () => {
  const [session] = sanitizeConversations([legacySession]);
  expect(session).toMatchObject({ ...legacySession, mode: "free", updatedAt: createdAt, modelAnswers: [],
    turns: [{ ...legacyTurn, answerQuality: "", conveyedFactIds: [] }] });
  const [inquiry] = sanitizeConversations([{ ...legacySession, mode: "inquiry", facts, turns: [{
    ...legacyTurn, revealedFactIds: ["f1"],
  }] }]);
  expect(inquiry.turns[0]).toMatchObject({ answerQuality: "", conveyedFactIds: [], revealedFactIds: ["f1"] });
});

it("sanitizes answer metadata, filters unknown fact and question ids, and rejects malformed field types", () => {
  const model = { questionTurnId: "opening", answer: "Two nights.", translation: "2泊です。" };
  const learner = newTurn({ role: "learner", text: "Two night", answerQuality: "full", conveyedFactIds: ["f1", "unknown", "f1"] });
  const [session] = sanitizeConversations([{ ...legacySession, mode: "answer", facts, turns: [legacyTurn, learner],
    modelAnswers: [model, model, { ...model, questionTurnId: learner.id }] }]);
  expect(session.mode).toBe("answer");
  expect(session.turns[1]).toMatchObject({ answerQuality: "full", conveyedFactIds: ["f1"] });
  expect(session.modelAnswers).toEqual([model]);
  for (const patch of [{ answerQuality: "invalid" }, { answerQuality: false }, { conveyedFactIds: "f1" }, { conveyedFactIds: [5] }]) {
    expect(sanitizeConversations([{ ...legacySession, turns: [{ ...legacyTurn, ...patch }] }])).toEqual([]);
  }
  expect(sanitizeConversations([{ ...legacySession, modelAnswers: [{ ...model, translation: null }] }])).toEqual([]);
});

it("parses a role-card opening, trims text and normalizes missing or duplicate IDs", () => {
  expect(parseAnswerStart(" ```json\n" + JSON.stringify(start) + "\n``` ")).toEqual({ ...start, title: "ホテル", openingReading: "" });
  const result = parseAnswerStart(JSON.stringify({ ...start, facts: [
    { label: " 宿泊日数 ", detail: " 2泊 " }, { ...facts[1], id: "f1" }, { ...facts[2], id: "f1" }, null,
    { label: "invalid", detail: 1 }, ...facts,
  ] }));
  expect(result.facts).toHaveLength(5);
  expect(result.facts.map((fact) => fact.id)).toEqual(["f1", "f2", "f3", "f4", "f5"]);
  expect(result.facts[0]).toEqual(facts[0]);
});

it("rejects incomplete openings and fewer than three usable facts", () => {
  for (const patch of [{ title: "" }, { scenario: 1 }, { mission: null }, { opening: " " }, { facts: facts.slice(0, 2) }]) {
    expect(() => parseAnswerStart(JSON.stringify({ ...start, ...patch }))).toThrow(t("talk-answer-error-missing-start"));
  }
  for (const content of ["null", "[]", "invalid JSON"]) {
    expect(() => parseAnswerStart(content)).toThrow(t("talk-answer-error-missing-start"));
  }
});

it("normalizes unknown quality without granting full credit and filters/deduplicates fact ids", () => {
  const result = parseAnswerReply(JSON.stringify({
    answerQuality: "invalid", unclearReason: " 不明 ", conveyedFactIds: ["f1", "unknown", 5, "f1"],
    reply: " How many guests? ", replyReading: null, corrected: "Two nights.", reasons: "複数形",
    correctedTranslation: "2泊です。", suggestion: "I will stay two nights.", suggestionReason: "理由",
  }), facts);
  expect(result).toEqual({
    answerQuality: "", unclearReason: "不明", conveyedFactIds: ["f1"], reply: "How many guests?", replyReading: "",
    replyTranslation: "", corrected: "Two nights.", correctedTranslation: "2泊です。", correctedReading: "", reasons: "複数形",
    suggestion: "", suggestionReading: "", suggestionTranslation: "", suggestionReason: "",
  });
  expect(parseAnswerReply('{"reply":"Next?","conveyedFactIds":false}', facts)).toMatchObject({ answerQuality: "", conveyedFactIds: [] });
  expect(() => parseAnswerReply("null", facts)).toThrow(t("talk-error-missing-reply"));
});

it.each(["full", "partial", "none"] as const)("keeps valid fact conveyance independently of %s answer quality", (answerQuality) => {
  expect(parseAnswerReply(JSON.stringify({
    answerQuality, unclearReason: "人数が不明です。", conveyedFactIds: ["f1"], reply: "How many guests?",
    suggestion: "I will stay for two nights.", suggestionTranslation: "2泊します。", suggestionReason: "自然な表現",
  }), facts)).toMatchObject({
    answerQuality, unclearReason: answerQuality === "full" ? "" : "人数が不明です。", conveyedFactIds: ["f1"],
    suggestion: "I will stay for two nights.", suggestionTranslation: "2泊します。", suggestionReason: "自然な表現",
  });
});

it("counts only learner conveyance, recomputes progress after an edit and stops at coverage or eight answers", () => {
  const opening = newTurn({ role: "assistant", text: start.opening, conveyedFactIds: ["f3"] });
  const first = newTurn({ role: "learner", text: "Two night", answerQuality: "full", conveyedFactIds: ["f1"] });
  const secondQuestion = newTurn({ role: "assistant", text: "How many guests?" });
  const second = newTurn({ role: "learner", text: "Two, and breakfast please.", answerQuality: "full", conveyedFactIds: ["f2", "f3"] });
  const closing = newTurn({ role: "assistant", text: "Thank you." });
  const turns = [opening, first, secondQuestion, second, closing];
  expect(conveyedFactIds({ turns })).toEqual(new Set(["f1", "f2", "f3"]));
  expect(conveyedFactIds({ turns: turns.slice(0, -2) })).toEqual(new Set(["f1"]));
  expect(summarizeAnswerPractice({ facts, turns: turns.slice(0, -2) })).toEqual({ total: 3, conveyed: [facts[0]], missed: facts.slice(1) });
  expect(shouldFinishAnswerPractice({ facts, turns: turns.slice(0, -2) })).toBe(false);
  expect(shouldFinishAnswerPractice({ facts, turns })).toBe(true);
  expect(shouldFinishAnswerPractice({ facts, turns: Array(7).fill(first) })).toBe(false);
  expect(shouldFinishAnswerPractice({ facts, turns: Array(8).fill(first) })).toBe(true);
  expect(answerPracticeQuestions({ facts, turns })).toEqual([opening, secondQuestion]);
  expect(answerPracticeQuestions({ facts, turns: turns.slice(0, -2) })).toEqual([opening, secondQuestion]);
});

it("generates the scenario in the requested context with native role-card details and calibrated difficulty", async () => {
  setLevelOverride("English", "A2");
  chat.mockResolvedValueOnce(JSON.stringify(start));
  expect(await requestAnswerStart({ ...params, recentTitles: ["Shop"], topicRequest: " Hotel " })).toMatchObject({ facts });
  const messages = chat.mock.calls[0][1];
  expect(messages[0].content).toContain('BOTH in Japanese, never in the target language');
  expect(messages[0].content).toContain("never request the learner's real personal information");
  expect(messages[0].content).toContain("If topicRequest is provided, follow it first");
  expect(messages[0].content).toContain("A2");
  expect(JSON.parse(messages[1].content as string)).toEqual({ recentTitles: ["Shop"], topicRequest: "Hotel" });
});

it("prompts against the preceding question, includes the role card, and judges grammar separately", async () => {
  setLevelOverride("English", "B1");
  const turns = [newTurn({ role: "assistant", text: start.opening })];
  chat.mockResolvedValueOnce(JSON.stringify({ reply: "How many guests?", answerQuality: "full", conveyedFactIds: ["f1"] }));
  expect(await requestAnswerReply({ ...params, scenario: start.scenario, mission: start.mission, facts, turns, learnerText: "Two night." }))
    .toMatchObject({ answerQuality: "full", conveyedFactIds: ["f1"] });
  const messages = chat.mock.calls[0][1];
  expect(messages[0].content).toContain("PREVIOUS partner question");
  expect(messages[0].content).toContain("Grammar errors alone must not lower answerQuality");
  expect(messages[0].content).toContain("judged on meaning, not wording");
  expect(messages[0].content).toContain("specific follow-up");
  expect(messages[0].content).toContain("learnerTurnNumber reaches 8");
  expect(messages[0].content).toContain("B1");
  expect(JSON.parse(messages[1].content as string)).toMatchObject({
    roleCard: facts, previouslyConveyedFactIds: [], learnerTurnNumber: 1,
    turns: [{ role: "assistant", text: start.opening }], learnerText: "Two night.",
  });
});

it("parses model answers in question order, requires each answer and translation, and drops unknown IDs", async () => {
  const first = { questionTurnId: "q1", answer: "Two nights.", translation: "2泊です。" };
  const second = { questionTurnId: "q2", answer: "Two guests.", translation: "2人です。" };
  expect(parseAnswerDebrief(JSON.stringify({ modelAnswers: [second, { ...first, questionTurnId: "unknown" }, first, first] }), ["q1", "q2"]))
    .toEqual([first, second]);
  expect(() => parseAnswerDebrief(JSON.stringify({ modelAnswers: [first, { ...second, translation: "" }] }), ["q1", "q2"]))
    .toThrow(t("talk-answer-error-missing-debrief"));
  const [session] = sanitizeConversations([{ ...legacySession, mode: "answer", facts, endedAt: createdAt,
    turns: [{ ...legacyTurn, id: "q1" }, newTurn({ role: "learner", text: "Two", conveyedFactIds: ["f1"] }),
      newTurn({ role: "assistant", text: "How many guests?" })] }]);
  const questionTurnId = session.turns[2].id;
  chat.mockResolvedValueOnce(JSON.stringify({ modelAnswers: [first, { ...second, questionTurnId }] }));
  expect(await requestAnswerDebrief({ ...params, session })).toEqual([first, { ...second, questionTurnId }]);
  expect(JSON.parse(chat.mock.calls[0][1][1].content as string)).toMatchObject({
    roleCard: facts, questions: [{ questionTurnId: "q1", text: start.opening }, { questionTurnId, text: "How many guests?" }],
  });
});

it("localizes all answer-mode keys with matching placeholders", () => {
  const keys = Object.keys(talkMessages.en).filter((key) => key.startsWith("talk-answer-") || key === "talk-mode-answer");
  expect(keys.length).toBeGreaterThan(10);
  for (const table of Object.values(talkMessages)) {
    for (const key of keys) {
      const localized = (table as Record<string, string>)[key];
      expect(localized).toBeTruthy();
      expect(localized.match(/\{[^}]+\}/g)).toEqual((talkMessages.en as Record<string, string>)[key].match(/\{[^}]+\}/g));
    }
  }
});
