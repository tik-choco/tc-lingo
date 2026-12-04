// Structured chat calls use the task's resolved HTTP or room model.
import { streamChatCompletion } from "@tik-choco/mistai";
import type { ChatMessage } from "@tik-choco/mistai";
import { t } from "../i18n";
import type { ResolvedLlmTargetV1 } from "./llmConfig";
import type { LlmConnection } from "./llmConnection";
import { requestNetworkChat } from "./network";
import {
  parseAnswerVerdict,
  parseCardCandidates,
  parseCardConsistencyResult,
  parseCardMergeGroups,
  parseClozeVariation,
  parseFeedback,
  parseRetryFeedback,
  parseSentenceCards,
  parseTopicFanOutPlan,
  parseTopicSuggestion,
} from "./parse";
import type {
  AnswerVerdict,
  CardCandidate,
  CardConsistencyResult,
  CardMergeGroup,
  FeedbackResult,
  RetryFeedbackResult,
  SentenceCardCandidate,
  TopicFanOutPlan,
  TopicSuggestion,
} from "./parse";
import { readingAid, readingSpec } from "./languages";
import { levelInstruction } from "./level";
import { intentPromptList, PRACTICE_SCENES, scenePromptGuidance } from "./intents";
import type { CommunicativeIntent, PracticeScene, PracticeTaskKind } from "./intents";

function chatConfig(target: ResolvedLlmTargetV1) {
  return {
    baseUrl: target.baseUrl.trim().replace(/\/+$/, ""),
    apiKey: target.apiKey,
    model: target.model,    reasoningEffort: target.reasoningEffort,
  };
}

// Mistai currently adds a Bearer header even when the configured key is blank.
const fetchWithoutAuthorization: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.delete("Authorization");
  return fetch(input, { ...init, headers });
};

export function chatText(connection: LlmConnection, messages: ChatMessage[], onDelta?: (delta: string) => void): Promise<string> {
  if (connection.kind === "network") {
    return requestNetworkChat(connection.roomId, messages, connection.model, connection.reasoningEffort, onDelta);
  }
  const config = chatConfig(connection.target);
  return streamChatCompletion(config, messages, onDelta, config.apiKey.trim() ? undefined : fetchWithoutAuthorization);
}

/** Shared one-shot JSON round-trip over the configured transport. Exported
 * for the sibling LLM-call modules (lib/reading.ts, lib/conversation.ts,
 * lib/grammar.ts) so they don't each reimplement the transport branch. */
export async function chatJson(connection: LlmConnection, systemPrompt: string, userPayload: unknown): Promise<string> {
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify(userPayload) },
  ];
  const content = await chatText(connection, messages);
  if (!content.trim()) throw new Error(t("error-empty-response"));
  return content;
}

/** Models occasionally return JSON the parser rejects (e.g. an empty
 * "corrected" for an off-topic answer). Ask once more before surfacing an
 * error; transport errors are not retried here. */
async function chatJsonWithParseRetry<T>(parse: (content: string) => T, connection: LlmConnection, systemPrompt: string, userPayload: unknown): Promise<T> {
  const first = await chatJson(connection, systemPrompt, userPayload);
  try {
    return parse(first);
  } catch {
    return parse(await chatJson(connection, systemPrompt, userPayload));
  }
}

const INTENT_ACHIEVEMENT_GUIDANCE = `Judge whether the learner's ORIGINAL answer (not the correction) accomplishes the communicative intent for the task: "yes" if it clearly accomplishes it, "partial" if attempted but incomplete or unclear, "no" if it does not. Grammar errors alone do not make it "no"; missing the communicative function does. "partial" covers any on-task attempt at the right function that falls short — for example only one side of a comparison, an opinion without a reason, a goal without a specific solution or benefit, a single vague step, or a problem named but not explained. Reserve "no" for answers that perform a different communicative function, are off-topic, answer a different question, or are only a word or a copy of the prompt. Use "" only if no intent can be judged.`;

function condenseBulletFormat(scene: PracticeScene): string {
  switch (scene) {
    case "presentation": return "slide bullet points";
    case "meeting": return "meeting-note bullet points";
    case "business-writing": return "summary bullet points for a message";
    default: return "key-point bullet notes";
  }
}

const CONDENSE_CORRECTION_GUIDANCE = `Keep the learner's choices wherever valid, but improve the bullets to capture the key points accurately and concisely. Use parallel structure and natural noun phrases where appropriate, without forcing complete sentences. Put one bullet per line starting with "- ". "corrected" must never be empty: if the learner's answer is unrelated, empty, or not a summary, write model bullets summarizing the source paragraph being condensed instead.`;
const CONDENSE_REASONS_GUIDANCE = `Cover missing or distorted key information, unnecessary detail kept, noun-phrase and parallel structure, concision, register for the scene, and grammar (noting what is already good where relevant).`;
const CONDENSE_ACHIEVEMENT_GUIDANCE = `Judge the learner's ORIGINAL answer (not the correction) on content, not language: grammar errors, telegraphic wording, or imperfect parallel structure never lower this judgment (address them only in "reasons"). "yes" if every key point is present and accurate, even when minor or decorative details are left out (leaving them out is correct). "partial" if a key point is missing or distorted, or the bullets mostly copy whole source sentences including trivial detail. "no" if the answer does not summarize this source (unrelated, generic, or a single vague line).`;

export async function requestFeedback(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  topicPrompt: string;
  intent: CommunicativeIntent | "";
  scene: PracticeScene;
  kind?: PracticeTaskKind;
  sourceText?: string;
  userText: string;
}): Promise<FeedbackResult> {
  // Calibration is aimed at the retryPrompt/reasons rather than the
  // corrected text itself — a correction must stay fully natural regardless
  // of the learner's level, only the follow-up question and how deep the
  // explanation goes should be pitched to it.
  const level = levelInstruction(params.targetLanguage);
  const levelHint = level
    ? `${level} Apply this calibration especially to the "retryPrompt" follow-up question you write, and pitch the depth of your "reasons" explanations to the same level; the corrected text itself must still be fully natural ${params.targetLanguage}.`
    : "";
  // Always-visible reading aid (e.g. pinyin for Chinese — see
  // lib/languages.ts readingAid): only ask for the extra reading keys when
  // the target language actually has one, so the prompt/response stay
  // unchanged for every other language.
  const aid = readingAid(params.targetLanguage);
  const readingKeys = aid
    ? `, "correctedReading" (${aid.llmInstruction}, for the "corrected" text), "retryPromptReading" (${aid.llmInstruction}, for the "retryPrompt" text)`
    : "";
  if (params.kind === "condense") {
    const format = condenseBulletFormat(params.scene);
    const parsed = await chatJsonWithParseRetry(parseFeedback,
      params.connection,
      `You are TC Lingo's writing coach. The learner is producing output in ${params.targetLanguage}; explanations must be written in ${params.nativeLanguage}. The learner's text is an attempt to condense the supplied sourceText into 2-4 concise ${format}. ${CONDENSE_CORRECTION_GUIDANCE} Return 2-4 improved bullets in ${params.targetLanguage}. In "reasons", explain the feedback in ${params.nativeLanguage}. ${CONDENSE_REASONS_GUIDANCE} ${CONDENSE_ACHIEVEMENT_GUIDANCE} Write a transfer follow-up on a different, familiar subject: "retryPrompt" must contain a NEW self-contained short prose paragraph (30-50 words) and an instruction to condense it into 2-3 ${format}, all in ${params.targetLanguage}. Do not give away the key points or require specialist knowledge.${level ? `${level} Apply this calibration to the new paragraph and the depth of the explanations, while keeping corrected bullets fully natural.` : ""} Return only JSON with exactly these keys: "corrected" (the improved ${params.targetLanguage} bullets), "correctedTranslation" (their ${params.nativeLanguage} translation), "reasons" (explanation in ${params.nativeLanguage}), "intent" ("summarize"), "intentAchieved" ("yes", "partial", or "no"), "retryPrompt" (the new paragraph and instruction in ${params.targetLanguage}), "retryPromptTranslation" (a ${params.nativeLanguage} translation of the entire retryPrompt), "retryKeywords" (an empty array [])${readingKeys}. Do not restate the original answer.`,
      { topicPrompt: params.topicPrompt, intent: "summarize", scene: params.scene, kind: params.kind, sourceText: params.sourceText ?? "", learnerText: params.userText },
    );
    return { ...parsed, intent: "summarize", retryKeywords: [] };
  }
  const guidance = scenePromptGuidance(params.scene);
  const sceneHint = guidance ? ` Keep the corrected text and the retry prompt appropriate to this scene: ${guidance}` : "";
  const parsed = await chatJsonWithParseRetry(parseFeedback,
    params.connection,
    `You are TC Lingo's writing/speaking coach. The learner is producing output in ${params.targetLanguage}; explanations must be written in ${params.nativeLanguage}. Given a topic prompt and the learner's attempt, correct their text naturally (fix grammar, word choice, and unnatural phrasing while preserving their intended meaning), and explain the key reasons for each correction in ${params.nativeLanguage} (concise, bullet-like sentences). If the given intent is empty, infer the topic's main communicative intent from this fixed list: ${intentPromptList("explain")}; otherwise echo the given intent unchanged. ${INTENT_ACHIEVEMENT_GUIDANCE} If you discuss the judgment in "reasons", write it in ${params.nativeLanguage}. Write one short follow-up question in ${params.targetLanguage} asking the learner to perform the SAME communicative intent on a DIFFERENT, related-but-new subject or scenario (not the original topic), answerable in 1-3 sentences, so they reuse the corrected patterns in a new context. Use a familiar subject or supply enough context that no new specialist knowledge is required.${sceneHint} Return only JSON with exactly these keys: "corrected" (the corrected ${params.targetLanguage} text), "correctedTranslation" (a ${params.nativeLanguage} translation of "corrected", for a learner who can't read it unaided), "reasons" (explanation in ${params.nativeLanguage}), "intent" (the given or inferred intent id from the fixed list), "intentAchieved" ("yes", "partial", "no", or ""), "retryPrompt" (a short follow-up prompt in ${params.targetLanguage}), "retryPromptTranslation" (a ${params.nativeLanguage} translation of "retryPrompt", for a learner who can't read it unaided), "retryKeywords" (an array of 2-4 short ${params.targetLanguage} keywords or short fact phrases for the new subject, never a full model sentence)${readingKeys}. Do not restate the original text.${levelHint}`,
    { topicPrompt: params.topicPrompt, intent: params.intent, scene: params.scene, learnerText: params.userText },
  );
  return parsed;
}

/** "Check my answer" pass over a retry (follow-up) answer: same corrected +
 * reasons shape as requestFeedback but scoped to just the retry exchange, no
 * further retryPrompt. Called on demand from PracticeView, not automatically
 * on every retry keystroke. */
export async function requestRetryFeedback(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  topicPrompt: string;
  intent: CommunicativeIntent | "";
  scene: PracticeScene;
  kind?: PracticeTaskKind;
  sourceText?: string;
  retryPrompt: string;
  retryAnswer: string;
}): Promise<RetryFeedbackResult> {
  const aid = readingAid(params.targetLanguage);
  const readingKeys = aid ? `, "correctedReading" (${aid.llmInstruction}, for the "corrected" text)` : "";
  if (params.kind === "condense") {
    const format = condenseBulletFormat(params.scene);
    const parsed = await chatJsonWithParseRetry(parseRetryFeedback,
      params.connection,
      `You are TC Lingo's writing coach. The learner is producing output in ${params.targetLanguage}; explanations must be written in ${params.nativeLanguage}. The learner is now condensing the NEW paragraph contained in retryPrompt into 2-3 concise ${format}. Judge the retry answer against the paragraph inside retryPrompt, not the initial topic or its sourceText. ${CONDENSE_CORRECTION_GUIDANCE} Return 2-3 improved bullets in ${params.targetLanguage}. In "reasons", explain the feedback in ${params.nativeLanguage}. ${CONDENSE_REASONS_GUIDANCE} ${CONDENSE_ACHIEVEMENT_GUIDANCE} Return only JSON with exactly these keys: "corrected" (the improved ${params.targetLanguage} bullets), "correctedTranslation" (their ${params.nativeLanguage} translation), "reasons" (explanation in ${params.nativeLanguage}), "intentAchieved" ("yes", "partial", or "no")${readingKeys}. Do not restate the original answer.${levelInstruction(params.targetLanguage)}`,
      { topicPrompt: params.topicPrompt, intent: "summarize", scene: params.scene, kind: params.kind, sourceText: params.sourceText ?? "", retryPrompt: params.retryPrompt, retryAnswer: params.retryAnswer },
    );
    return parsed;
  }
  const guidance = scenePromptGuidance(params.scene);
  const sceneHint = guidance ? ` Keep the corrected text appropriate to this scene: ${guidance}` : "";
  const parsed = await chatJsonWithParseRetry(parseRetryFeedback,
    params.connection,
    `You are TC Lingo's writing/speaking coach. The learner is producing output in ${params.targetLanguage}; explanations must be written in ${params.nativeLanguage}. They already got feedback on an initial attempt at the topic prompt, and are now answering a short follow-up question (retryPrompt) meant to let them retry using the corrected pattern. Given the topic prompt, the follow-up question, and the learner's answer to it, correct their answer naturally (fix grammar, word choice, and unnatural phrasing while preserving their intended meaning) and explain the key reasons for each correction in ${params.nativeLanguage} (concise, bullet-like sentences). In "reasons", also briefly note if the answer did not actually accomplish the given communicative intent; if intent is empty, infer the intended communicative goal from the follow-up question. Judge the retry answer against the retryPrompt, not the initial topic. ${INTENT_ACHIEVEMENT_GUIDANCE} Keep all reasons in ${params.nativeLanguage}.${sceneHint} Return only JSON with exactly these keys: "corrected" (the corrected ${params.targetLanguage} text), "correctedTranslation" (a ${params.nativeLanguage} translation of "corrected", for a learner who can't read it unaided), "reasons" (explanation in ${params.nativeLanguage}), "intentAchieved" ("yes", "partial", "no", or "")${readingKeys}. Do not restate the original answer.${levelInstruction(params.targetLanguage)}`,
    { topicPrompt: params.topicPrompt, intent: params.intent, scene: params.scene, retryPrompt: params.retryPrompt, retryAnswer: params.retryAnswer },
  );
  return parsed;
}

export async function requestTopicSuggestion(params: {
  connection: LlmConnection;
  kind: PracticeTaskKind;
  targetLanguage: string;
  nativeLanguage: string;
  recentTitles: string[];
  /** Optional shared theme (from planTopicFanOut) to loosely build on, so
   * topics generated together across several languages feel coordinated
   * rather than random. Omit for a normal single-language suggestion. */
  theme?: string;
  /** Optional due-for-review card fronts (spaced re-use, see CLAUDE.md's
   * core loop diagram) to loosely weave into the generated topic, so
   * practice output naturally re-exercises vocabulary the learner is due to
   * review instead of always drawing on fresh words. Omit or pass [] for a
   * normal suggestion with no review tie-in. */
  reviewWords?: string[];
  /** Optional free-text description of what kind of topic the learner wants
   * right now (e.g. "travel topics", "expressions for business email"),
   * written in any language. When present, generation should honor it,
   * taking priority over the shared theme hint above and inferring the scene.
   * Omit for a normal suggestion with no specific request. */
  topicRequest?: string;
  /** Optional level-calibration prompt fragment (lib/level.ts
   * levelInstruction) so suggested topics match the learner's estimated
   * proficiency. Omit/"" when the level is still unknown. */
  levelHint?: string;
}): Promise<TopicSuggestion> {
  const topicRequest = params.topicRequest?.trim() ?? "";
  const condense = params.kind === "condense";
  const sceneGuidance = PRACTICE_SCENES.filter((scene) => scene !== "").map((scene) =>
    `"${scene}": ${scenePromptGuidance(scene)}${condense ? ` Use 2-4 concise ${condenseBulletFormat(scene)}.` : ""}`,
  ).join("\n");
  const themeHint = params.theme
    ? ` Loosely build today's topic around this shared theme if it fits naturally: "${params.theme}". Don't force it.`
    : "";
  const reviewHint = params.reviewWords?.length
    ? ` The learner is due to review these words/phrases (reviewWords): if 1-2 fit naturally, ${condense ? "use them in the source paragraph without requiring them in the summary" : "include a sentence in prompt nudging the learner to try using them"}. If none fit naturally, ignore reviewWords entirely.`
    : "";
  const taskGuidance = condense
    ? `Write a self-contained source paragraph in ${params.targetLanguage} of about 50-90 words, shorter for low levels and a bit longer for advanced learners. Write natural explanatory prose, not bullets, containing 2-4 key points plus some less important detail that the learner can omit. All information needed must be in the paragraph. The prompt must be a short instruction in ${params.targetLanguage} asking the learner to condense it into 2-4 concise bullets in the format for the inferred scene. Set intent to "summarize" and keywords to []. Do not provide keyword hints or model bullets.`
    : `Make the prompt answerable in about 60-90 seconds or a short paragraph. Choose the topic's main communicative intent from this fixed list: ${intentPromptList("explain")}. Vary the communicative intents suggested by recentTitles where natural. Provide 2-4 short target-language keywords or short fact phrases as hints, never a full model sentence. Leave sourceText and sourceTranslation empty.`;
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's topic generator. Suggest one short, concrete speaking/writing topic for a learner of ${params.targetLanguage} (whose native language is ${params.nativeLanguage}). The learner selected the "${params.kind}" task kind; follow it regardless of topicRequest. Infer "scene" from topicRequest, which can be written in any language. Set "scene" to one of ${PRACTICE_SCENES.filter(Boolean).map((scene) => `"${scene}"`).join(", ")} only when topicRequest clearly implies that scene; otherwise use "". When topicRequest is empty, use "scene": ""; prefer everyday, personal, or opinion topics over abstract ones. When topicRequest is provided, follow its subject matter first, taking priority over the shared theme and avoiding repeats. Test expression, not new knowledge; use familiar subjects or supply enough context. Avoid repeating any topic in recentTitles, and deliberately vary the theme/domain from the most recent titles (if they lean on one area, switch to opinions, memories, plans, culture, or light hypotheticals) where natural.${themeHint}
If "scene" is not empty, frame the communicative task and its register according to the corresponding guidance below. For an unspecified scene, use natural general language${condense ? " and 2-4 concise key-point bullet notes" : ""}.
${sceneGuidance}
${taskGuidance}${reviewHint}${params.levelHint ?? ""}
Return only JSON with exactly these keys: "title" (a short label in ${params.nativeLanguage}), "prompt" (the actual instruction/question in ${params.targetLanguage}), "promptTranslation" (a ${params.nativeLanguage} translation of prompt), "scene" (the inferred scene id or ""), "intent" (one intent id as specified above), "keywords" (an array of strings as specified above), "sourceText" (${condense ? `the paragraph in ${params.targetLanguage}` : '""'}), "sourceTranslation" (${condense ? `a ${params.nativeLanguage} translation of the whole paragraph` : '""'}).`,
    { recentTitles: params.recentTitles, reviewWords: params.reviewWords ?? [], topicRequest },
  );
  return parseTopicSuggestion(content, params.kind);
}

/** Orchestrator step for studying several languages at once: given each
 * target language's recent topic titles, picks one shared theme (so topics
 * generated together feel coordinated) and which candidate languages are
 * actually worth dispatching a fresh topic to this round. The caller then
 * fans out one requestTopicSuggestion (worker) call per planned target, run
 * in parallel — same orchestrator-plans/worker-executes shape as
 * tc-translate's lib/simultaneousTranslate.ts planTranslationFanOut. */
export async function planTopicFanOut(params: {
  connection: LlmConnection;
  nativeLanguage: string;
  candidateLanguages: string[];
  recentTitlesByLanguage: Record<string, string[]>;
  /** Optional free-text description of what kind of topic the learner wants
   * right now, in any language (see requestTopicSuggestion's topicRequest).
   * When present, the shared theme should be built around it instead of
   * picked freely. Omit for a normal fan-out with no specific request. */
  topicRequest?: string;
}): Promise<TopicFanOutPlan> {
  if (params.candidateLanguages.length <= 1) {
    return { theme: "", targets: params.candidateLanguages };
  }
  const requestHint =
    params.topicRequest && params.topicRequest.trim()
      ? ` The learner described what kind of topic they want (topicRequest): "${params.topicRequest.trim()}". Build the shared theme around this request. The workers will use the learner's selected task kind and infer the scene from the original topicRequest.`
      : "";
  const content = await chatJson(
    params.connection,
    `You are the orchestrator for TC Lingo's multi-language practice planner. The learner studies several languages at once: ${params.candidateLanguages.join(", ")} (native language: ${params.nativeLanguage}). Given each language's recently used topic titles (recentTitlesByLanguage), pick one short shared theme, written in ${params.nativeLanguage}, that today's topics across all these languages can loosely share, and decide which of the candidate languages should get a freshly generated topic dispatched to a topic-generation worker this round — normally all of them.${requestHint} Return only JSON: {"theme": string, "targets": string[]}. "targets" must be a subset of candidateLanguages, in their original order.`,
    { candidateLanguages: params.candidateLanguages, recentTitlesByLanguage: params.recentTitlesByLanguage, topicRequest: params.topicRequest?.trim() ?? "" },
  );
  return parseTopicFanOutPlan(content, params.candidateLanguages);
}

export async function requestMistakeCards(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  original: string;
  corrected: string;
  reasons: string;
}): Promise<CardCandidate[]> {
  const reading = readingSpec(params.targetLanguage);
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's flashcard extractor. From a learner's original attempt, the corrected ${params.targetLanguage} version, and the explanation of what changed, pick 1 to 3 of the most reusable words or short phrases the learner should drill (prioritize things they got wrong or phrased awkwardly, not things that were already correct). For each, return a card. Return only JSON: an array of objects, each with exactly these keys: "front" (the ${params.targetLanguage} word/phrase, in its dictionary/base form — never conjugated or inflected to match a particular sentence), "reading" (${reading.llmInstruction}), "meaning" (translation/definition in ${params.nativeLanguage}), "exampleSentence" (a natural short example sentence in ${params.targetLanguage} using it, ideally adapted from the corrected text — front may appear as-is, or as a single naturally inflected form of it, whichever fits the sentence's grammar; prefer a sentence whose context strongly cues the target expression, so the blank below isn't fillable by many unrelated words), "exampleSentenceTranslation" (a ${params.nativeLanguage} translation of "exampleSentence", for a learner who can't read it unaided), "context" (when/how it's used, in ${params.nativeLanguage}), "cloze" (exampleSentence with that occurrence of front — verbatim or inflected — replaced by "___" as one contiguous span, so substituting the span back into cloze's blank reproduces exampleSentence exactly; front itself must stay untouched in its base form even when cloze's blank needs an inflected form to fit; the blanked span must cover ONLY the core target expression — at most about 4 words — leaving the rest of exampleSentence intact as context sufficient to determine the answer; never blank most of the sentence; EXCEPTION — for a discontinuous expression, i.e. front written with "..." between its parts, e.g. "not ... any", blank each part separately instead, in order, one "___" per part (each still at most about 4 words), so substituting them back in order reproduces exampleSentence exactly). Return an empty array if nothing is worth drilling.${levelInstruction(params.targetLanguage)}`,
    { original: params.original, corrected: params.corrected, reasons: params.reasons },
  );
  return parseCardCandidates(content);
}

/** The `lingo-card-inbox` receive flow's optional "AIで語彙を抽出" step (see
 * lib/cardInbox.ts / lib/inboxCandidates.ts for the deterministic mapping
 * this supplements): given a translated sentence pair pulled from a
 * tc-translate history item, pick reusable vocabulary from the ${targetLanguage}
 * side worth drilling. Same one-shot JSON shape as requestMistakeCards, just
 * fed a translation pair instead of a correction. */
export async function requestTranslationCards(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  sourceText: string;
  translationText: string;
}): Promise<CardCandidate[]> {
  const reading = readingSpec(params.targetLanguage);
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's flashcard extractor. From a source sentence and its ${params.targetLanguage} translation, pick 1 to 3 of the most reusable words or short phrases from the ${params.targetLanguage} translation that a learner should drill (prioritize vocabulary and set phrases over grammar particles or proper nouns). For each, return a card. Return only JSON: an array of objects, each with exactly these keys: "front" (the ${params.targetLanguage} word/phrase, in its dictionary/base form — never conjugated or inflected to match a particular sentence), "reading" (${reading.llmInstruction}), "meaning" (translation/definition in ${params.nativeLanguage}), "exampleSentence" (a natural short example sentence in ${params.targetLanguage} using it, ideally the translation itself or adapted from it — front may appear as-is, or as a single naturally inflected form of it, whichever fits the sentence's grammar; prefer a sentence whose context strongly cues the target expression, so the blank below isn't fillable by many unrelated words), "exampleSentenceTranslation" (a ${params.nativeLanguage} translation of "exampleSentence", for a learner who can't read it unaided), "context" (when/how it's used, in ${params.nativeLanguage}), "cloze" (exampleSentence with that occurrence of front — verbatim or inflected — replaced by "___" as one contiguous span, so substituting the span back into cloze's blank reproduces exampleSentence exactly; front itself must stay untouched in its base form even when cloze's blank needs an inflected form to fit; the blanked span must cover ONLY the core target expression — at most about 4 words — leaving the rest of exampleSentence intact as context sufficient to determine the answer; never blank most of the sentence; EXCEPTION — for a discontinuous expression, i.e. front written with "..." between its parts, e.g. "not ... any", blank each part separately instead, in order, one "___" per part (each still at most about 4 words), so substituting them back in order reproduces exampleSentence exactly). Return an empty array if nothing is worth drilling.${levelInstruction(params.targetLanguage)}`,
    { sourceText: params.sourceText, translation: params.translationText },
  );
  return parseCardCandidates(content);
}

/** lib/sentenceCards.ts's "save the corrected sentence as-is" flow: given the
 * changed sentences pulled out of a practice correction, get a reading and a
 * native-language translation for each without letting the model rewrite the
 * sentence itself — the sentence text saved to the card must be exactly what
 * the AI already corrected, not a second, possibly divergent rewrite. */
export async function requestSentenceCardInfo(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  sentences: string[];
}): Promise<SentenceCardCandidate[]> {
  const reading = readingSpec(params.targetLanguage);
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's sentence-card assistant. For each ${params.targetLanguage} sentence given, provide its reading (${reading.llmInstruction}) and a natural translation in ${params.nativeLanguage}. Return the input sentence unchanged as "sentence" — do not rewrite, correct, or paraphrase it. Return only JSON: an array of objects, each with exactly these keys: "sentence" (the original ${params.targetLanguage} sentence, unchanged), "reading", "translation".`,
    { sentences: params.sentences },
  );
  return parseSentenceCards(content);
}

/** CardsView's "類似カードを整理" cleanup tool: given the learner's current
 * deck (one language's worth, as currently filtered/shown by the caller),
 * finds groups of cards that aren't worth reviewing as separate cards —
 * true duplicates, near-synonyms covering the same meaning, or the same
 * core word/phrase differing only in grammatical form (tense, singular/
 * plural, conjugation, politeness level, minor spelling variant) — and
 * proposes one consolidated replacement card per group. The caller (never
 * this function) applies any of the proposed merges, and only after the
 * learner reviews and accepts them (lib/cards.ts mergeCards). */
export async function requestCardMerges(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  cards: Array<{ id: string; front: string; reading: string; meaning: string; exampleSentence: string; context: string; cloze: string }>;
}): Promise<CardMergeGroup[]> {
  if (params.cards.length < 2) return [];
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's flashcard deck curator. The learner has too many ${params.targetLanguage} review cards (native language: ${params.nativeLanguage}) and wants help consolidating ones that don't need to stay separate. Given the full list of cards (each with an "id"), find groups of 2 or more cards that are redundant to review individually: true duplicates, near-synonyms that cover the same meaning, or the same core word/phrase differing only in grammatical form (tense, singular/plural, verb conjugation, politeness/formality level, or a minor spelling variant). Do NOT group cards that test genuinely different vocabulary, meanings, or usages, even if they look superficially similar — when in doubt, leave them ungrouped. For each group, propose one consolidated replacement card that preserves the learning value of the originals (e.g. mention notable alternate forms in "context" or weave them into "exampleSentence" when useful, instead of silently dropping them). Return only JSON: an array of objects, each with exactly these keys: "cardIds" (array of the original card ids being merged, from the input), "merged" (an object with "front", "reading", "meaning", "exampleSentence", "context", "cloze" — same shape as the input cards; "front" must be the dictionary/base form of the merged word/phrase — never conjugated or inflected to match "exampleSentence"; "cloze" must be "exampleSentence" with one contiguous span — "front" itself, or a single naturally inflected form of it that fits the sentence's grammar — replaced by "___", so substituting that span back into "cloze"'s blank reproduces "exampleSentence" exactly; the blanked span must cover ONLY the core target expression — at most about 4 words — leaving the rest of "exampleSentence" intact as context sufficient to determine the answer; never blank most of the sentence; EXCEPTION — for a discontinuous "front" (written with "..." between its parts, e.g. "not ... any"), blank each part separately instead, in order, one "___" per part (each still at most about 4 words), so substituting them back in order reproduces "exampleSentence" exactly), "reason" (one short sentence in ${params.nativeLanguage} explaining why these were grouped). Return an empty array if nothing should be merged.`,
    { cards: params.cards },
  );
  return parseCardMergeGroups(
    content,
    new Set(params.cards.map((c) => c.id)),
  );
}

/** lib/reviewConsistencyCheck.ts's background QA pass: cards occasionally
 * come out of extraction/merging with a `cloze` blank that doesn't actually
 * align with `front`-or-an-inflected-form-of-it inside `exampleSentence`
 * (see requestMistakeCards/requestTranslationCards/requestCardMerges's
 * cloze-consistency instruction, which this exists to catch when a model
 * didn't follow it) — the caller already runs a deterministic alignment
 * check (lib/clozeFill.ts's deriveClozeGaps) first and only reaches this
 * when that fails, since alignment can't be verified with plain string
 * matching alone for languages without whitespace word boundaries (Japanese,
 * Chinese, ...). Best-effort — callers treat a thrown/malformed response as
 * "assume consistent, don't touch the card". */
export async function requestCardConsistencyCheck(params: {
  connection: LlmConnection;
  targetLanguage: string;
  card: { front: string; exampleSentence: string; cloze: string };
}): Promise<CardConsistencyResult> {
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's flashcard QA checker. A flashcard has a "front" (the word/phrase to drill, in its dictionary/base form), an "exampleSentence", and a "cloze" version of exampleSentence with one or more spans — front itself, a single naturally inflected form of it (tense, number, conjugation), or (when front is a discontinuous expression written with "..." between its parts, e.g. "not ... any") each part in order — replaced by "___". Check whether cloze's blank(s), filled back in in order, exactly reproduce exampleSentence (ignoring only whitespace differences) AND the filled-in span(s) really are front (or its parts, in order) or a natural inflected form. If both hold, return {"consistent": true}. If not, fix it: for a single-span front, re-blank whichever contiguous span of exampleSentence is front or an inflected form of it; for a discontinuous front, re-blank each of its parts separately, in order — do NOT change front to match the sentence's inflection, front must stay in its original dictionary/base form (parts separated by "..." for a discontinuous expression). Return {"consistent": false, "front": <front, unchanged, UNLESS it genuinely never occurs in exampleSentence in any form at all — only then adjust it to a word/phrase that actually does>, "cloze": <exampleSentence with the correct span(s) replaced by "___", so substituting them back in order reproduces exampleSentence exactly>}. This is ${params.targetLanguage} text. Return only JSON with exactly the keys described above.`,
    { front: params.card.front, exampleSentence: params.card.exampleSentence, cloze: params.card.cloze },
  );
  return parseCardConsistencyResult(content);
}

/** lib/reviewClozeVariation.ts's background variety generator: a card
 * reviewed for the Nth time keeps showing the exact same cloze sentence,
 * which risks the learner memorizing that one sentence instead of
 * genuinely recalling "front" — this generates a fresh natural sentence
 * using the same word/phrase (verbatim or naturally inflected) in different
 * wording/context each time, kept ephemeral (never persisted; the card's own
 * stored cloze/exampleSentence stay canonical). Unlike the card-generating
 * prompts above, the model isn't asked to author a pre-blanked cloze at all —
 * it just points out which span of its own new sentence is the fill, and
 * parseClozeVariation blanks that span out deterministically, so the
 * returned cloze/answer can never drift apart the way free-form cloze text
 * could. Also asks for a `nativeLanguage` translation of the new sentence
 * (ReviewView's question-phase translation toggle, since the card's own
 * stored `exampleSentenceTranslation` doesn't apply to this different
 * sentence) — best-effort, defaults to "" on omission (see
 * parseClozeVariation), never a failure on its own. */
export async function requestClozeVariation(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  card: { front: string; reading: string; meaning: string; exampleSentence: string };
}): Promise<{ cloze: string; answer: string; translation: string }> {
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's flashcard variety generator. The learner has reviewed this card before; showing the exact same example sentence every time risks them memorizing that sentence instead of genuinely recalling the word. Given the card's "front" (the ${params.targetLanguage} word/phrase, in its dictionary/base form), "meaning", and its original "exampleSentence", write ONE new, natural ${params.targetLanguage} example sentence that uses front — as-is, or as a single naturally inflected form of it (tense, number, conjugation), whichever fits the new sentence's grammar — clearly different in wording and context from the original exampleSentence. Prefer a sentence whose context strongly cues the target expression, so the blank isn't fillable by many unrelated words. Return only JSON: {"sentence": <your new sentence>, "answer": <the exact contiguous span of "sentence" that is front or its inflected form — i.e. what the learner should type to correctly fill that position; keep this span to only the core expression, at most about 4 words, leaving the rest of "sentence" as context sufficient to determine it — never make "answer" most of the sentence>, "translation": <a natural ${params.nativeLanguage} translation of your new "sentence">}.`,
    { front: params.card.front, reading: params.card.reading, meaning: params.card.meaning, originalExampleSentence: params.card.exampleSentence },
  );
  return parseClozeVariation(content);
}

/** The review tab's second-opinion judge: strict string matching (lib/srs.ts
 * judgeAnswer / lib/clozeFill.ts judgeClozeAnswer) can't tell a synonym, a
 * right-word-wrong-form slip, or an alternative spelling from a genuinely
 * wrong answer, so when a non-blank typed answer fails the strict check (or
 * only earns a strict "near" that isn't the deterministic lemma-match case)
 * and an LLM connection exists, this gives a three-way verdict on the typed
 * answer for THIS card, plus a constructive `rewrite` — same spirit as the
 * practice tab's corrected text — so the learner gets something useful out
 * of the attempt they put effort into even when it doesn't strictly match.
 * Judges against `displayedCloze`/`expectedAnswer` — the sentence actually
 * shown to the learner and the exact text that fills its blank (which may be
 * an inflected form of `card.front`) — never against the card's own stored
 * `cloze`, which can differ from what's on screen when an ephemeral
 * lib/reviewClozeVariation.ts variation is showing instead. Best-effort —
 * callers fall back to the strict judgement on any error rather than
 * surfacing one. */
export async function judgeReviewAnswer(params: {
  connection: LlmConnection;
  targetLanguage: string;
  nativeLanguage: string;
  card: { front: string; reading: string; meaning: string; context: string };
  /** The cloze sentence actually shown to the learner (card's own `cloze`,
   * or an ephemeral variation's) — "" for a non-cloze (plain recall-from-
   * meaning) card. */
  displayedCloze: string;
  /** The exact text that fills displayedCloze's blank(s) (lib/clozeFill.ts's
   * deriveClozeGaps, or the variation's own answer) — may be an inflected
   * form of card.front, or (for a multi-blank cloze) each gap's fill joined
   * with a space, in blank order. Equals card.front for a non-cloze card. */
  expectedAnswer: string;
  typedAnswer: string;
  /** When System One already graded the answer, explain that verdict. */
  fixedVerdict?: AnswerVerdict["verdict"];
}): Promise<AnswerVerdict> {
  const fixedVerdictInstruction = params.fixedVerdict
    ? ` The verdict has already been set to "${params.fixedVerdict}". Use that verdict in the JSON and write feedback consistent with it.`
    : "";
  const content = await chatJson(
    params.connection,
    `You are TC Lingo's review-answer judge. A learner of ${params.targetLanguage} (native language: ${params.nativeLanguage}) was reviewing a flashcard: shown the card's meaning (and its cloze sentence when present), they had to recall and type the ${params.targetLanguage} expression that fills the blank. "front" is the target expression's dictionary/base form, given only as context; "expectedAnswer" is the exact text that correctly fills THIS blank (it may be an inflected form of front — past tense, plural, a conjugation — when the sentence's grammar needs one). When "cloze" has more than one "___", front is a discontinuous expression (its parts written with "..." between them) and expectedAnswer is each blank's fill IN ORDER separated by spaces — the learner was instructed to answer in that same space-separated, in-order format, so judge their typed answer as that whole sequence: "correct" needs every part to naturally fill its blank with the same meaning as expectedAnswer, and "near" covers a part with the right word but wrong form/minor spelling rather than a fully correct sequence. Their typed answer did not match expectedAnswer exactly. Classify the typed answer as one of three verdicts: "correct" — a synonym, alternative spelling/script, or equivalent phrasing that naturally and grammatically fills the blank(s) in "cloze" (when present) with the card's meaning; "near" — the learner clearly recalled the right word (e.g. typed front's dictionary form instead of expectedAnswer's inflected form, or produced some other wrong grammatical form: wrong tense, singular/plural, conjugation, politeness/formality level, or a minor spelling/typo slip) but didn't produce the exact form this blank needs; "wrong" — the answer means something different, is unrelated, or is not a recognizable attempt at the expected expression. Be fair but not lenient — close in spelling but different in meaning is "wrong", not "near". The learner put effort into this attempt, so ALSO give them something constructive regardless of verdict: whenever "cloze" is non-empty and their typed answer is a real, recognizable word/expression attempt in ${params.targetLanguage} (even for "wrong" — as long as it isn't gibberish or a completely unrelated word), produce "rewrite": "cloze" with its blank(s) filled so the LEARNER's OWN expression is used correctly there — fix whatever inflection, collocation, or word order is needed, keep the rest of the sentence as-is, and if the learner's expression truly cannot work in this context at all, use the nearest natural alternative to it instead. Return only JSON with exactly these keys: "verdict" ("correct", "near", or "wrong"), "rewrite" (as described above; "" when "cloze" is empty or the typed answer isn't a usable expression attempt to build one from), "note" (one short sentence in ${params.nativeLanguage}, always phrased around what the LEARNER typed, never describing expectedAnswer itself as missing or wrong: if correct, confirm the learner's expression also works and mention expectedAnswer; if near, tell the learner concretely what to change in what they typed to reach expectedAnswer — e.g. "change it to past tense" or "add り at the end" — not a description of expectedAnswer in isolation; if wrong, briefly say how their answer differs in meaning from expectedAnswer; whenever "rewrite" is non-empty, fold in a brief explanation of it too — why the learner's own expression still works as used in "rewrite", or what had to change to make it fit, or why it couldn't work here and what the nearest alternative is instead).${fixedVerdictInstruction}`,
    {
      front: params.card.front,
      reading: params.card.reading,
      meaning: params.card.meaning,
      context: params.card.context,
      cloze: params.displayedCloze,
      expectedAnswer: params.expectedAnswer,
      typedAnswer: params.typedAnswer,
    },
  );
  return parseAnswerVerdict(content);
}
