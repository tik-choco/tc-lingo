import type { AnswerPracticeModelAnswer, AnswerQuality, ConversationSession, ConversationTurn, InquiryFact } from "../types";
import type { ConversationReplyResult, ConversationStartResult } from "./conversation";
import type { LlmConnection } from "./llmConnection";
import { APPROPRIATENESS_REVIEW, parseReplySuggestion, suggestionKeys } from "./conversation";
import { readingAid } from "./languages";
import { levelInstruction } from "./level";
import { chatJson } from "./llm";
import { extractJson } from "./parse";
import { t } from "../i18n";

const MAX_LEARNER_TURNS = 8;
const FICTIONAL_ROLE = "Use only generic, neutral everyday situations and fictional role-card details; never request the learner's real personal information or use niche technical topics.";

export interface AnswerStartResult extends ConversationStartResult {
  mission: string;
  facts: InquiryFact[];
}

export interface AnswerReplyResult extends ConversationReplyResult {
  answerQuality: AnswerQuality;
  unclearReason: string;
  conveyedFactIds: string[];
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseAnswerStart(content: string): AnswerStartResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = record(extractJson(content));
  } catch {
    throw new Error(t("talk-answer-error-missing-start"));
  }
  const title = readString(parsed.title);
  const scenario = readString(parsed.scenario);
  const mission = readString(parsed.mission);
  const opening = readString(parsed.opening);
  const facts: InquiryFact[] = [];
  if (Array.isArray(parsed.facts)) {
    for (const entry of parsed.facts) {
      const item = record(entry);
      const label = readString(item.label);
      const detail = readString(item.detail);
      if (!label || !detail) continue;
      facts.push({ id: readString(item.id), label, detail });
      if (facts.length === 5) break;
    }
  }
  if (!title || !scenario || !mission || !opening || facts.length < 3) {
    throw new Error(t("talk-answer-error-missing-start"));
  }
  if (facts.some((fact) => !fact.id) || new Set(facts.map((fact) => fact.id)).size !== facts.length) {
    facts.forEach((fact, i) => { fact.id = `f${i + 1}`; });
  }
  return {
    title, scenario, mission, facts, opening,
    openingReading: readString(parsed.openingReading),
    openingTranslation: readString(parsed.openingTranslation),
  };
}

export async function requestAnswerStart(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  recentTitles: string[];
  topicRequest?: string;
}): Promise<AnswerStartResult> {
  const { connection, targetLanguage, nativeLanguage, recentTitles } = params;
  const aid = readingAid(targetLanguage);
  const keys = [
    `"title" (short scenario label in ${nativeLanguage})`,
    `"scenario" (one sentence in ${nativeLanguage} specifying the setting and the roles of the partner and learner)`,
    `"mission" (1-2 sentences in ${nativeLanguage} explaining what the learner needs to communicate by answering the partner's questions)`,
    `"facts" (3-5 fictional role-card items, each with a unique "id" such as "f1", a short "label" and concrete "detail", BOTH in ${nativeLanguage}, never in the target language)`,
    `"opening" (your natural first question in ${targetLanguage}, 1-2 short sentences, asking for one role-card item without giving away its answer)`,
    `"openingTranslation" (translation of "opening" in ${nativeLanguage})`,
  ];
  if (aid) keys.push(`"openingReading" (the reading of "opening", as ${aid.llmInstruction})`);
  const content = await chatJson(connection, [
    `You are TC Lingo's conversation partner for a learner of ${targetLanguage} (native language: ${nativeLanguage}). Invent a short scenario in which the partner naturally needs to ask the learner questions: for example, interviewing a fictional store clerk, welcoming a hotel guest, helping a customer in a shop, or asking questions after a short talk about a school event.`,
    FICTIONAL_ROLE,
    "Avoid repeating recentTitles. If topicRequest is provided, follow it first within these everyday, fictional constraints; replace any real personal details in it with neutral fictional ones. Give the learner a role card containing all the information they need to answer your questions. Make each item concrete and independently conveyable. Write its labels and details in the native language so the learner must formulate the target-language answers themselves.",
    `Return only JSON with exactly these keys: ${keys.join(", ")}.${levelInstruction(targetLanguage)}`,
  ].join(" "), { recentTitles, topicRequest: params.topicRequest?.trim() ?? "" });
  return parseAnswerStart(content);
}

export function parseAnswerReply(content: string, facts: InquiryFact[]): AnswerReplyResult {
  const parsed = record(extractJson(content));
  const reply = readString(parsed.reply);
  if (!reply) throw new Error(t("talk-error-missing-reply"));
  const answerQuality = parsed.answerQuality === "full" || parsed.answerQuality === "partial" || parsed.answerQuality === "none"
    ? parsed.answerQuality : "";
  const knownIds = new Set(facts.map((fact) => fact.id));
  const ids = Array.isArray(parsed.conveyedFactIds)
    ? parsed.conveyedFactIds.filter((id): id is string => typeof id === "string" && knownIds.has(id)) : [];
  const corrected = readString(parsed.corrected);
  return {
    answerQuality,
    unclearReason: answerQuality === "full" ? "" : readString(parsed.unclearReason),
    conveyedFactIds: [...new Set(ids)],
    reply,
    replyReading: readString(parsed.replyReading),
    replyTranslation: readString(parsed.replyTranslation),
    corrected,
    correctedReading: corrected ? readString(parsed.correctedReading) : "",
    correctedTranslation: corrected ? readString(parsed.correctedTranslation) : "",
    reasons: corrected ? readString(parsed.reasons) : "",
    ...parseReplySuggestion(parsed, corrected),
  };
}

export function conveyedFactIds({ turns }: Pick<ConversationSession, "turns">): Set<string> {
  const conveyed = new Set<string>();
  for (const turn of turns) {
    if (turn.role === "learner") for (const id of turn.conveyedFactIds ?? []) conveyed.add(id);
  }
  return conveyed;
}

export function summarizeAnswerPractice(session: Pick<ConversationSession, "facts" | "turns">) {
  const conveyed = conveyedFactIds(session);
  return {
    total: session.facts.length,
    conveyed: session.facts.filter((fact) => conveyed.has(fact.id)),
    missed: session.facts.filter((fact) => !conveyed.has(fact.id)),
  };
}

export function shouldFinishAnswerPractice(session: Pick<ConversationSession, "facts" | "turns">): boolean {
  const { total, missed } = summarizeAnswerPractice(session);
  return (total > 0 && missed.length === 0) || session.turns.filter((turn) => turn.role === "learner").length >= MAX_LEARNER_TURNS;
}

export async function requestAnswerReply(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  scenario: string;
  mission: string;
  facts: InquiryFact[];
  turns: ConversationTurn[];
  learnerText: string;
}): Promise<AnswerReplyResult> {
  const { connection, targetLanguage, nativeLanguage, scenario, mission, facts, turns, learnerText } = params;
  const aid = readingAid(targetLanguage);
  const keys = [
    `"answerQuality" ("full", "partial", or "none", judged against the previous partner question)`,
    `"unclearReason" (in ${nativeLanguage}, explain what was missing or unclear; "" if full)`,
    `"conveyedFactIds" (array of role-card ids actually conveyed in learnerText, or [])`,
    `"reply" (your next in-role line in ${targetLanguage})`,
  ];
  if (aid) keys.push(`"replyReading" (the reading of "reply", as ${aid.llmInstruction})`);
  keys.push(`"replyTranslation" (translation of "reply" in ${nativeLanguage})`);
  keys.push(`"corrected" (corrected ${targetLanguage} text, or "" if nothing to correct)`);
  if (aid) keys.push(`"correctedReading" (the reading of "corrected", as ${aid.llmInstruction}, or "" if "corrected" is "")`);
  keys.push(`"correctedTranslation" (translation of "corrected" in ${nativeLanguage}, or "" if "corrected" is "")`);
  keys.push(`"reasons" (concise explanation in ${nativeLanguage}, or "" if nothing to correct)`);
  keys.push(...suggestionKeys(targetLanguage, nativeLanguage, aid?.llmInstruction));
  const content = await chatJson(connection, [
    `You are TC Lingo's conversation partner for a learner of ${targetLanguage} (native language: ${nativeLanguage}). Stay in the role described in scenario. The learner holds the fictional information in roleCard; ask questions to elicit it rather than supply it yourself. ${FICTIONAL_ROLE}`,
    'Before replying, judge learnerText as an answer to the PREVIOUS partner question (the latest assistant turn), not the next question you will ask. Use "full" if it conveys the needed information consistent with the role card, "partial" if it is vague, incomplete, or partly inaccurate, and "none" if it does not answer, misunderstands the question, or conveys no needed information. Grammar errors alone must not lower answerQuality when the meaning is clear.',
    "Report conveyedFactIds only for role-card items actually and accurately conveyed by learnerText, judged on meaning, not wording. Even a partial answer may convey some facts; never give credit for information supplied only by the partner, implied by the question, or added in corrected or suggestion.",
    `React naturally in ${targetLanguage} in 1-2 short sentences. Ask only questions answerable from the fictional role card. If the answer is vague or incomplete, ask a specific follow-up without giving away the answer; otherwise ask about a different, still-unconveyed role-card item. If the learner asks for clarification, rephrase the question simply. Cover every role-card item, but do not get stuck on one item: move on after repeated difficulty and return later if time allows. Prioritize items not yet asked about when time is short.`,
    `When the union of previouslyConveyedFactIds and this answer's conveyedFactIds covers all role-card items, or learnerTurnNumber reaches ${MAX_LEARNER_TURNS}, wrap up naturally without another question. Otherwise always ask one question; do not end early.`,
    `Separately review learnerText as feedback: ${APPROPRIATENESS_REVIEW} Preserve the learner's intended meaning; do not add missing role-card details to the correction or suggestion. Return only JSON with these keys in this exact order: ${keys.join(", ")}.${levelInstruction(targetLanguage)}`,
  ].join(" "), {
    scenario, mission, roleCard: facts, previouslyConveyedFactIds: [...conveyedFactIds({ turns })],
    learnerTurnNumber: turns.filter((turn) => turn.role === "learner").length + 1,
    turns: turns.map(({ role, text }) => ({ role, text })), learnerText,
  });
  return parseAnswerReply(content, facts);
}

/** Every partner line is a question except the closing line at automatic completion. */
export function answerPracticeQuestions(session: Pick<ConversationSession, "facts" | "turns">): ConversationTurn[] {
  const turns = shouldFinishAnswerPractice(session) && session.turns.at(-1)?.role === "assistant"
    ? session.turns.slice(0, -1) : session.turns;
  return turns.filter((turn) => turn.role === "assistant");
}

export function parseAnswerDebrief(content: string, questionIds: string[]): AnswerPracticeModelAnswer[] {
  const parsed = record(extractJson(content));
  const knownIds = new Set(questionIds);
  const answers = new Map<string, AnswerPracticeModelAnswer>();
  if (Array.isArray(parsed.modelAnswers)) {
    for (const entry of parsed.modelAnswers) {
      const item = record(entry);
      const questionTurnId = readString(item.questionTurnId);
      const answer = readString(item.answer);
      const translation = readString(item.translation);
      if (knownIds.has(questionTurnId) && !answers.has(questionTurnId) && answer && translation) {
        answers.set(questionTurnId, { questionTurnId, answer, translation });
      }
    }
  }
  if (answers.size !== knownIds.size) throw new Error(t("talk-answer-error-missing-debrief"));
  return questionIds.map((id) => answers.get(id)!);
}

export async function requestAnswerDebrief(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  session: ConversationSession;
}): Promise<AnswerPracticeModelAnswer[]> {
  const { connection, targetLanguage, nativeLanguage, session } = params;
  const questions = answerPracticeQuestions(session).map(({ id, text }) => ({ questionTurnId: id, text }));
  if (!questions.length) return [];
  const content = await chatJson(connection, [
    `You are TC Lingo's language coach. The answer-practice dialogue has ended. For EVERY question in questions, write one natural model answer in ${targetLanguage} that a fictional learner following roleCard could have given, and translate it into ${nativeLanguage}. Use the dialogue context for follow-up questions. Do not invent real personal information; base your answers on the role card, not the learner's mistakes.`,
    `Return only JSON with a single key "modelAnswers", an array of objects with "questionTurnId" (copy it exactly), "answer" (in ${targetLanguage}), and "translation" (in ${nativeLanguage}). Include every supplied question exactly once.${levelInstruction(targetLanguage)}`,
  ].join(" "), {
    scenario: session.scenario, roleCard: session.facts, questions,
    turns: session.turns.map(({ role, text }) => ({ role, text })),
  });
  return parseAnswerDebrief(content, questions.map((question) => question.questionTurnId));
}
