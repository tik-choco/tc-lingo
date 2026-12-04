// Topic + PracticeAttempt CRUD. Persistence keys: tc-lingo:topics-v1,
// tc-lingo:attempts-v1. Same-topic repeated practice (round 1/2/3) is the
// core differentiator this app is built around — see CLAUDE.md.
import type { AttemptRound, PracticeAttempt, Topic } from "../types";
import { isIntent, isPracticeScene, isPracticeTaskKind, sanitizeIntentAchievement, sanitizeKeywords } from "./intents";
import type { CommunicativeIntent, IntentAchievement, PracticeScene, PracticeTaskKind } from "./intents";
import { loadDomainJson, newId, nextUpdatedAt, saveJson, subscribeStorage, type StorageWriteOptions } from "./storage";
import { persistDeletions } from "./sync/tombstones";

const TOPICS_NAME = "topics-v1";
const ATTEMPTS_NAME = "attempts-v1";

/** Exported so lib/sync/snapshot.ts can validate remote topics with the
 * exact same rules used to load local ones. `updatedAt` is optional here to
 * accept topics saved before the sync feature existed — see sanitizeTopics. */
export function isTopic(value: unknown): value is Topic {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.title === "string" &&
    typeof r.prompt === "string" &&
    (r.promptTranslation === undefined || typeof r.promptTranslation === "string") &&
    (r.intent === undefined || typeof r.intent === "string") &&
    (r.scene === undefined || typeof r.scene === "string") &&
    (r.kind === undefined || typeof r.kind === "string") &&
    (r.sourceText === undefined || typeof r.sourceText === "string") &&
    (r.sourceTranslation === undefined || typeof r.sourceTranslation === "string") &&
    (r.keywords === undefined || Array.isArray(r.keywords)) &&
    typeof r.custom === "boolean" &&
    (r.language === undefined || typeof r.language === "string") &&
    typeof r.createdAt === "string" &&
    (r.updatedAt === undefined || typeof r.updatedAt === "string")
  );
}

/** Same optional-`updatedAt` convention as isTopic — see sanitizeAttempts. */
export function isAttempt(value: unknown): value is PracticeAttempt {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  // Optional intent judgments are normalized by sanitizeAttempts, even
  // when malformed, so a bad judgment never discards the learner's work.
  return (
    typeof r.id === "string" &&
    typeof r.topicId === "string" &&
    (r.round === 1 || r.round === 2 || r.round === 3) &&
    typeof r.createdAt === "string" &&
    typeof r.original === "string" &&
    (r.usedKeywordHint === undefined || typeof r.usedKeywordHint === "boolean") &&
    (r.peekedPrevious === undefined || typeof r.peekedPrevious === "boolean") &&
    typeof r.corrected === "string" &&
    (r.correctedReading === undefined || typeof r.correctedReading === "string") &&
    (r.correctedTranslation === undefined || typeof r.correctedTranslation === "string") &&
    typeof r.reasons === "string" &&
    typeof r.retryPrompt === "string" &&
    (r.retryKeywords === undefined || Array.isArray(r.retryKeywords)) &&
    (r.retryUsedKeywordHint === undefined || typeof r.retryUsedKeywordHint === "boolean") &&
    (r.retryPromptReading === undefined || typeof r.retryPromptReading === "string") &&
    (r.retryPromptTranslation === undefined || typeof r.retryPromptTranslation === "string") &&
    typeof r.retryAnswer === "string" &&
    (r.retryCorrected === undefined || typeof r.retryCorrected === "string") &&
    (r.retryCorrectedReading === undefined || typeof r.retryCorrectedReading === "string") &&
    (r.retryCorrectedTranslation === undefined || typeof r.retryCorrectedTranslation === "string") &&
    (r.retryReasons === undefined || typeof r.retryReasons === "string") &&
    (r.updatedAt === undefined || typeof r.updatedAt === "string")
  );
}

function normalizeTopicMaterial(input: { kind?: PracticeTaskKind; sourceText?: string; sourceTranslation?: string }): Pick<Topic, "kind" | "sourceText" | "sourceTranslation"> {
  const sourceText = input.sourceText?.trim() ?? "";
  if (isPracticeTaskKind(input.kind) && input.kind === "condense" && sourceText) {
    return { kind: "condense", sourceText, sourceTranslation: input.sourceTranslation?.trim() ?? "" };
  }
  return { kind: "explain", sourceText: "", sourceTranslation: "" };
}

/** Filters + backfills a raw array into valid Topics: `language` predates
 * multi-language support (backfilled to ""); `promptTranslation` predates
 * the translation-reveal feature (backfilled to ""); `intent`/`keywords`
 * predate intent-based practice (backfilled to "" / []); `scene` defaults to
 * general practice (""); legacy topics (or those missing source material)
 * use the explain kind; `updatedAt` predates
 * the sync feature (backfilled to `createdAt`, same rationale as cards.ts's
 * sanitizeCards). Exported so lib/sync/snapshot.ts can apply identical
 * sanitization to a remote snapshot's topics. */
export function sanitizeTopics(raw: unknown): Topic[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isTopic).map((t) => {
    const material = normalizeTopicMaterial(t);
    return {
      ...t,
      ...material,
      language: t.language ?? "",
      promptTranslation: t.promptTranslation ?? "",
      intent: material.kind === "condense" ? "summarize" : isIntent(t.intent) ? t.intent : "",
      scene: isPracticeScene(t.scene) ? t.scene : "",
      keywords: material.kind === "condense" ? [] : sanitizeKeywords(t.keywords),
      updatedAt: t.updatedAt ?? t.createdAt,
    };
  });
}

/** `retryCorrected`/`retryReasons` predate the retry-check feature on some
 * saved attempts — backfilled to "" (unchecked) rather than dropped, same
 * pattern as cards.ts's `language` backfill. `correctedReading`/
 * `retryPromptReading`/`retryCorrectedReading` predate the always-visible
 * reading-aid feature (lib/languages.ts readingAid) — backfilled to "" the
 * same way. Hint-usage flags and `retryKeywords` predate intent-based
 * practice — backfilled to false / [] respectively. Intent achievement
 * judgments default to "" (unjudged). `updatedAt` predates the
 * sync feature — backfilled to `createdAt`, same rationale as cards.ts's
 * sanitizeCards. Exported so
 * lib/sync/snapshot.ts can apply identical sanitization to a remote
 * snapshot's attempts. */
export function sanitizeAttempts(raw: unknown): PracticeAttempt[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isAttempt).map((a) => ({
    ...a,
    usedKeywordHint: a.usedKeywordHint ?? false,
    peekedPrevious: a.peekedPrevious ?? false,
    intentAchieved: sanitizeIntentAchievement(a.intentAchieved),
    correctedReading: a.correctedReading ?? "",
    correctedTranslation: a.correctedTranslation ?? "",
    retryPromptReading: a.retryPromptReading ?? "",
    retryPromptTranslation: a.retryPromptTranslation ?? "",
    retryKeywords: sanitizeKeywords(a.retryKeywords),
    retryUsedKeywordHint: a.retryUsedKeywordHint ?? false,
    retryIntentAchieved: sanitizeIntentAchievement(a.retryIntentAchieved),
    retryCorrected: a.retryCorrected ?? "",
    retryCorrectedReading: a.retryCorrectedReading ?? "",
    retryCorrectedTranslation: a.retryCorrectedTranslation ?? "",
    retryReasons: a.retryReasons ?? "",
    updatedAt: a.updatedAt ?? a.createdAt,
  }));
}

/** `language`, when given, also matches topics saved with "" (unassigned,
 * predating multi-language support) so they aren't orphaned out of view. */
export function loadTopics(language?: string): Topic[] {
  const topics = sanitizeTopics(loadDomainJson(TOPICS_NAME));
  return language ? topics.filter((t) => t.language === language || t.language === "") : topics;
}

function saveTopics(topics: Topic[], options?: StorageWriteOptions): void {
  saveJson(TOPICS_NAME, topics, options);
}

export function loadAttempts(): PracticeAttempt[] {
  return sanitizeAttempts(loadDomainJson(ATTEMPTS_NAME));
}

function saveAttempts(attempts: PracticeAttempt[], options?: StorageWriteOptions): void {
  saveJson(ATTEMPTS_NAME, attempts, options);
}

export function subscribeTopics(cb: () => void): () => void {
  return subscribeStorage(cb);
}

export function addTopic(input: {
  title: string;
  prompt: string;
  promptTranslation?: string;
  intent?: CommunicativeIntent | "";
  scene?: PracticeScene;
  kind?: PracticeTaskKind;
  sourceText?: string;
  sourceTranslation?: string;
  keywords?: string[];
  custom: boolean;
  language?: string;
}): Topic {
  const now = new Date().toISOString();
  const material = normalizeTopicMaterial(input);
  const topic: Topic = {
    id: newId(),
    title: input.title.trim(),
    prompt: input.prompt.trim(),
    promptTranslation: input.promptTranslation?.trim() ?? "",
    ...material,
    intent: material.kind === "condense" ? "summarize" : isIntent(input.intent) ? input.intent : "",
    scene: isPracticeScene(input.scene) ? input.scene : "",
    keywords: material.kind === "condense" ? [] : sanitizeKeywords(input.keywords),
    custom: input.custom,
    language: input.language ?? "",
    createdAt: now,
    updatedAt: now,
  };
  saveTopics([topic, ...loadTopics()]);
  return topic;
}

export function updateTopic(id: string, patch: Partial<Pick<Topic, "intent" | "keywords">>): void {
  const topics = loadTopics().map((topic) => topic.id === id ? {
    ...topic,
    intent: topic.kind === "condense" ? "summarize" : patch.intent === undefined ? topic.intent : isIntent(patch.intent) ? patch.intent : "",
    keywords: topic.kind === "condense" ? [] : patch.keywords === undefined ? topic.keywords : sanitizeKeywords(patch.keywords),
    updatedAt: nextUpdatedAt(topic.updatedAt),
  } : topic);
  saveTopics(topics);
}

export function deleteTopic(id: string): void {
  const topics = loadTopics();
  const attempts = loadAttempts();
  const orphanedAttempts = attempts.filter((a) => a.topicId === id);
  // The topic's attempts are deleted alongside it — record a tombstone for
  // each so a peer that still has one of
  // them removes it too instead of resurrecting it on the next sync.
  persistDeletions([
    { name: TOPICS_NAME, value: topics.filter((t) => t.id !== id) },
    { name: ATTEMPTS_NAME, value: attempts.filter((a) => a.topicId !== id) },
  ], [
    { store: "topics", records: [{ id, updatedAt: topics.find((t) => t.id === id)?.updatedAt }] },
    { store: "attempts", records: orphanedAttempts },
  ]);
}

export function attemptsForTopic(topicId: string, attempts = loadAttempts()): PracticeAttempt[] {
  return attempts
    .filter((a) => a.topicId === topicId)
    .sort((a, b) => a.round - b.round);
}

export function isNextDayRetryReady(
  lastAttempt: Pick<PracticeAttempt, "round" | "createdAt"> | undefined,
  startOfToday = new Date().setHours(0, 0, 0, 0),
): boolean {
  return lastAttempt?.round === 2 && Date.parse(lastAttempt.createdAt) < startOfToday;
}

/** Next round to record for a topic: 1 if there's no attempt yet, otherwise
 * one past the highest existing round, capped at 3 (round 3 is the final
 * "翌日再挑戦" slot — the UI doesn't enforce that it actually happens the
 * next calendar day, it's just the intended cadence). Returns null once a
 * topic already has all three rounds. */
export function nextRoundFor(topicId: string): AttemptRound | null {
  const rounds = attemptsForTopic(topicId).map((a) => a.round);
  if (rounds.length === 0) return 1;
  const highest = Math.max(...rounds);
  return highest >= 3 ? null : ((highest + 1) as AttemptRound);
}

export interface NewAttemptInput {
  topicId: string;
  round: AttemptRound;
  original: string;
  usedKeywordHint?: boolean;
  peekedPrevious?: boolean;
  intentAchieved?: IntentAchievement;
  corrected?: string;
  correctedReading?: string;
  correctedTranslation?: string;
  reasons?: string;
  retryPrompt?: string;
  retryKeywords?: string[];
  retryUsedKeywordHint?: boolean;
  retryIntentAchieved?: IntentAchievement;
  retryPromptReading?: string;
  retryPromptTranslation?: string;
  retryAnswer?: string;
  retryCorrected?: string;
  retryCorrectedReading?: string;
  retryCorrectedTranslation?: string;
  retryReasons?: string;
}

export function addAttempt(input: NewAttemptInput): PracticeAttempt {
  const now = new Date().toISOString();
  const attempt: PracticeAttempt = {
    id: newId(),
    topicId: input.topicId,
    round: input.round,
    createdAt: now,
    original: input.original,
    usedKeywordHint: input.usedKeywordHint ?? false,
    peekedPrevious: input.peekedPrevious ?? false,
    intentAchieved: sanitizeIntentAchievement(input.intentAchieved),
    corrected: input.corrected ?? "",
    correctedReading: input.correctedReading ?? "",
    correctedTranslation: input.correctedTranslation ?? "",
    reasons: input.reasons ?? "",
    retryPrompt: input.retryPrompt ?? "",
    retryKeywords: sanitizeKeywords(input.retryKeywords),
    retryUsedKeywordHint: input.retryUsedKeywordHint ?? false,
    retryIntentAchieved: sanitizeIntentAchievement(input.retryIntentAchieved),
    retryPromptReading: input.retryPromptReading ?? "",
    retryPromptTranslation: input.retryPromptTranslation ?? "",
    retryAnswer: input.retryAnswer ?? "",
    retryCorrected: input.retryCorrected ?? "",
    retryCorrectedReading: input.retryCorrectedReading ?? "",
    retryCorrectedTranslation: input.retryCorrectedTranslation ?? "",
    retryReasons: input.retryReasons ?? "",
    updatedAt: now,
  };
  saveAttempts([...loadAttempts(), attempt]);
  return attempt;
}

export function updateAttempt(id: string, patch: Partial<Omit<NewAttemptInput, "topicId" | "round">>): void {
  const attempts = loadAttempts().map((a) => a.id === id ? {
    ...a,
    ...patch,
    retryKeywords: patch.retryKeywords === undefined ? a.retryKeywords : sanitizeKeywords(patch.retryKeywords),
    // A saved edit to an answer is not a newly judged answer.
    intentAchieved: patch.intentAchieved !== undefined ? sanitizeIntentAchievement(patch.intentAchieved)
      : patch.original !== undefined && patch.original !== a.original ? "" : a.intentAchieved,
    retryIntentAchieved: patch.retryIntentAchieved !== undefined ? sanitizeIntentAchievement(patch.retryIntentAchieved)
      : patch.retryAnswer !== undefined && patch.retryAnswer !== a.retryAnswer ? "" : a.retryIntentAchieved,
    updatedAt: nextUpdatedAt(a.updatedAt),
  } : a);
  saveAttempts(attempts);
}

/** Bulk-replaces the entire topic store with `topics` (one save, one change
 * event) — persistence only, no id lookup/merge. Only lib/sync/snapshot.ts
 * should call this; every other write path goes through addTopic/updateTopic/deleteTopic
 * above so `updatedAt`/tombstones stay correct. */
export function replaceTopicsForSync(topics: Topic[], options?: StorageWriteOptions): void {
  saveTopics(topics, options);
}

/** Bulk-replaces the entire attempt store with `attempts` (one save, one
 * change event) — persistence only, no id lookup/merge. Only
 * lib/sync/snapshot.ts should call this; every other write path goes through
 * addAttempt/updateAttempt above so `updatedAt`/tombstones stay correct. */
export function replaceAttemptsForSync(attempts: PracticeAttempt[], options?: StorageWriteOptions): void {
  saveAttempts(attempts, options);
}
