// The daily core loop: pick a topic, produce output, get structured AI
// feedback (原文/修正版/理由/再回答問題), retry in place, and optionally turn
// mistakes into review cards. Same-topic repetition (round 1/2/3) is driven
// entirely by lib/topics.ts's nextRoundFor.
import type { Ref } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { setAssistantContext } from "../lib/assistantContext";
import { Lightbulb, Loader2, Save, Sparkles, Square, Volume2 } from "lucide-preact";
import { addAttempt, addTopic, attemptsForTopic, isNextDayRetryReady, loadAttempts, loadTopics, nextRoundFor, subscribeTopics, updateAttempt, updateTopic } from "../lib/topics";
import { intentLabelKey, sceneLabelKey } from "../lib/intents";
import type { CommunicativeIntent, IntentAchievement, PracticeTaskKind } from "../lib/intents";
import type { AttemptRound, Card, PracticeAttempt, Topic } from "../types";
import { addCard, boostCardPriority, dueCards, PRIORITY_HIGH, PRIORITY_NORMAL } from "../lib/cards";
import { changedCorrectedSentences, saveSentenceCards } from "../lib/sentenceCards";
import { autoExtractMistakeCards, matchMistakeCards } from "../lib/autoExtract";
import { scoreCardImportanceBatch } from "../lib/decision";
import { effectiveBand, levelInstruction, recordOutputSample, subscribeLevels } from "../lib/level";
import { addTargetLanguage, loadSettings, subscribeSettings } from "../lib/settings";
import { useLlmConnection } from "../hooks/useLlmConnection";
import { connectionForTask } from "../lib/llmConnection";
import { hasPracticeModel } from "./practiceModel";
import { useSpeech } from "../hooks/useSpeech";
import { planTopicFanOut, requestFeedback, requestMistakeCards, requestRetryFeedback, requestTopicSuggestion } from "../lib/llm";
import { localizeNetworkError } from "../lib/network";
import type { CardCandidate, FeedbackResult } from "../lib/parse";
import { FeedbackPanel, RetryPromptField } from "../components/FeedbackPanel";
import { MistakeCardPicker } from "../components/MistakeCardPicker";
import { SpellingDrill } from "../components/SpellingDrill";
import { diffWords } from "../lib/diff";
import { correctedSentences, misspelledWords } from "../lib/spelling";
import { t } from "../i18n";
import { languageDisplayName } from "../lib/languages";
import type { PresentationDraft } from "../lib/presentationDraft";
import { bulletTextIsEmpty, continueBulletOnEnter, stripTrailingEmptyBullet } from "../lib/bulletInput";

/** Up to this many due-for-review card fronts get woven into topic
 * generation as spaced re-use hints (see requestTopicSuggestion's
 * reviewWords param and CLAUDE.md's core loop diagram). */
const MAX_REVIEW_WORDS_FOR_TOPIC = 5;

function applyBulletEdit(textarea: HTMLTextAreaElement, setValue: (value: string) => void, edit: { value: string; cursor: number }) {
  setValue(edit.value);
  requestAnimationFrame(() => {
    if (textarea.isConnected && textarea.value === edit.value) {
      textarea.setSelectionRange(edit.cursor, edit.cursor);
    }
  });
}

function seedBulletInput(textarea: HTMLTextAreaElement, setValue: (value: string) => void) {
  if (textarea.value === "") applyBulletEdit(textarea, setValue, { value: "- ", cursor: 2 });
}

function handleBulletEnter(e: KeyboardEvent, textarea: HTMLTextAreaElement, setValue: (value: string) => void) {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.keyCode === 229) return;
  const edit = continueBulletOnEnter(textarea.value, textarea.selectionStart, textarea.selectionEnd);
  if (edit) {
    e.preventDefault();
    applyBulletEdit(textarea, setValue, edit);
  }
}

function recentTopics(language: string): Topic[] {
  return loadTopics(language).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function mistakePriority(round: AttemptRound): number {
  return round >= 2 ? PRIORITY_HIGH : PRIORITY_NORMAL;
}

/** Inline display for a retry-answer "check my answer" result: reuses the
 * same diff + reasons layout as FeedbackPanel's corrected field, but scoped
 * to just the retry exchange (no original/retryPrompt fields to repeat).
 * `language` drives its own read-aloud button (independent useSpeech
 * instance from FeedbackPanel's — this is a separate piece of text). */
function RetryCheckResult({
  retryAnswer,
  retryCorrected,
  retryCorrectedReading,
  retryCorrectedTranslation,
  retryReasons,
  language,
  showReadingAids,
}: {
  retryAnswer: string;
  retryCorrected: string;
  retryCorrectedReading: string;
  retryCorrectedTranslation: string;
  retryReasons: string;
  language: string;
  showReadingAids: boolean;
}) {
  const chunks = diffWords(retryAnswer, retryCorrected);
  const speech = useSpeech();
  const speakId = "retry-corrected";
  const speaking = speech.speakingId === speakId;
  const loading = speech.loadingId === speakId;
  const [translationRevealed, setTranslationRevealed] = useState(false);
  return (
    <div class="feedback-field">
      <div class="topic-header">
        <h3>{t("practice-feedback-corrected")}</h3>
        {speech.supported && (
          <button
            type="button"
            class="speak-button"
            onClick={() => speech.speak(retryCorrected, language, speakId)}
            disabled={loading}
            aria-pressed={speaking}
            aria-label={speaking ? t("practice-speak-corrected-stop") : t("practice-speak-corrected")}
            title={speaking ? t("practice-speak-corrected-stop") : t("practice-speak-corrected")}
          >
            {loading ? <Loader2 size={14} class="speak-button-spin" /> : speaking ? <Square size={14} /> : <Volume2 size={14} />}
          </button>
        )}
      </div>
      <p class="feedback-diff">
        {chunks.filter((chunk) => chunk.op !== "removed").map((chunk, i) => (
          <span key={i} class={chunk.op === "same" ? undefined : `diff-${chunk.op}`}>
            {chunk.text}
          </span>
        ))}
      </p>
      {showReadingAids && retryCorrectedReading && <p class="reading-aid">{retryCorrectedReading}</p>}
      {retryCorrectedTranslation && (
        <div class="practice-translation-row">
          <button
            type="button"
            class="link-button practice-translation-toggle"
            aria-expanded={translationRevealed}
            onClick={() => setTranslationRevealed((v) => !v)}
          >
            {translationRevealed ? t("practice-translation-hide") : t("practice-translation-show")}
          </button>
          {translationRevealed && <p class="practice-translation">{retryCorrectedTranslation}</p>}
        </div>
      )}
      {retryReasons && (
        <>
          <h3>{t("practice-feedback-reasons")}</h3>
          <p class="feedback-reasons">{retryReasons}</p>
        </>
      )}
      {speech.speechError && <p class="speak-error">{speech.speechError}</p>}
    </div>
  );
}

function roundLabel(round: AttemptRound): string {
  return t(`practice-round-${round}`);
}

function IntentResult({ intent, achievement, unaided }: {
  intent: CommunicativeIntent | "";
  achievement: IntentAchievement;
  unaided: boolean;
}) {
  if (!intent || !achievement) {
    return unaided ? <span class="language-badge practice-unaided-badge">{t("practice-unaided-badge")}</span> : null;
  }
  const label = t(intentLabelKey(intent));
  const key = achievement === "yes" ? (unaided ? "practice-achieved-unaided" : "practice-achieved")
    : achievement === "partial" ? "practice-achieved-partial" : "practice-achieved-no";
  return <span class={achievement === "yes" ? "language-badge practice-achieved-badge" : "language-badge practice-result-badge"}>{t(key, { intent: label })}</span>;
}

/** A level-1 hint, never a model answer. The caller records the first reveal
 * separately from visibility so hiding it again doesn't erase hint usage. */
function KeywordHint({ keywords, revealed, disabled, onToggle }: {
  keywords: string[];
  revealed: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  if (keywords.length === 0) return null;
  return (
    <div class="practice-keyword-hint">
      <button type="button" class="link-button practice-keyword-toggle" aria-expanded={revealed} disabled={disabled} onClick={onToggle}>
        <Lightbulb size={14} aria-hidden="true" />
        {revealed ? t("practice-keyword-hint-hide") : t("practice-keyword-hint-show")}
      </button>
      {revealed && (
        <div class="language-chip-list">
          {keywords.map((keyword, i) => <span class="language-badge" key={i}>{keyword}</span>)}
        </div>
      )}
    </div>
  );
}

export function PracticeView({ presentation, onPresentationChange, onOpenAiSettings, sampleOpen, sampleCorrectionRef, showOnboarding }: {
  presentation?: PresentationDraft;
  onPresentationChange: (draft: PresentationDraft | undefined) => void;
  onOpenAiSettings: () => void;
  sampleOpen: boolean;
  sampleCorrectionRef: Ref<HTMLParagraphElement>;
  showOnboarding: boolean;
}) {
  const { connection: practiceConnection } = useLlmConnection("practice");
  const topicConnection = connectionForTask("topic");
  const cardsConnection = connectionForTask("cards");
  const canRequestFeedback = hasPracticeModel(practiceConnection);
  const canGenerateTopic = hasPracticeModel(topicConnection);
  const canGenerateCards = hasPracticeModel(cardsConnection);
  const speech = useSpeech();
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);

  /** Estimated CEFR band for the active language, "" while unknown (see
   * lib/level.ts) — shown as a small chip so the learner sees what
   * difficulty topic suggestions and feedback will target. */
  const [levelBand, setLevelBand] = useState(() => effectiveBand(settings.activeLanguage));
  useEffect(() => subscribeLevels(() => setLevelBand(effectiveBand(loadSettings().activeLanguage))), []);
  useEffect(() => setLevelBand(effectiveBand(settings.activeLanguage)), [settings.activeLanguage]);

  const [topics, setTopics] = useState<Topic[]>(() => loadTopics(settings.activeLanguage));
  // Deliberately starts on the topic chooser instead of auto-resuming the
  // newest topic: being dropped back into the same topic on every visit reads
  // as repetition fatigue. The chooser offers due retries and past topics.
  const [activeTopicId, setActiveTopicId] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<PracticeAttempt[]>(() =>
    activeTopicId ? attemptsForTopic(activeTopicId) : [],
  );

  useEffect(
    () =>
      subscribeTopics(() => {
        setTopics(loadTopics(loadSettings().activeLanguage));
        if (activeTopicId) setAttempts(attemptsForTopic(activeTopicId));
      }),
    [activeTopicId],
  );

  useEffect(() => {
    setAttempts(activeTopicId ? attemptsForTopic(activeTopicId) : []);
  }, [activeTopicId]);

  const activeTopic = topics.find((t) => t.id === activeTopicId) ?? null;
  const round = activeTopicId ? nextRoundFor(activeTopicId) : null;
  const previousAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;

  const [mode, setMode] = useState<PracticeTaskKind>("explain");
  const [topicRequest, setTopicRequest] = useState("");
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customTitle, setCustomTitle] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [customSource, setCustomSource] = useState("");
  const [generatingTopic, setGeneratingTopic] = useState(false);
  const [generatingAllTopics, setGeneratingAllTopics] = useState(false);
  const [batchGeneratedCount, setBatchGeneratedCount] = useState(0);

  const [text, setText] = useState("");
  const [pendingTopicIds, setPendingTopicIds] = useState<string[]>([]);
  const submitting = activeTopic !== null && pendingTopicIds.includes(activeTopic.id);
  // Leaving the prompt invalidates its UI updates even if the learner reopens it.
  const visibleSubmission = useRef<symbol | null>(null);
  useLayoutEffect(() => () => {
    visibleSubmission.current = null;
  }, [activeTopic?.id, settings.activeLanguage]);
  const [currentAttempt, setCurrentAttempt] = useState<PracticeAttempt | null>(null);
  const [retryAnswer, setRetryAnswer] = useState("");
  const condense = activeTopic?.kind === "condense";
  const answerIsEmpty = condense ? bulletTextIsEmpty(text) : !text.trim();
  const retryAnswerIsEmpty = condense ? bulletTextIsEmpty(retryAnswer) : !retryAnswer.trim();
  const submittedText = condense ? stripTrailingEmptyBullet(text) : text;
  const submittedRetryAnswer = condense ? stripTrailingEmptyBullet(retryAnswer) : retryAnswer;
  useLayoutEffect(() => {
    const answer = currentAttempt?.original ?? submittedText;
    setAssistantContext("practice", activeTopic ? [
      `Topic prompt: ${activeTopic.prompt.slice(0, 1000)}`,
      activeTopic.kind === "condense" && `Source paragraph: ${activeTopic.sourceText.slice(0, 1500)}`,
      activeTopic.intent && `Communicative intent: ${activeTopic.intent}`,
      (currentAttempt ? answer.trim() : !answerIsEmpty) && `Learner's answer: ${answer.slice(0, 1500)}`,
      currentAttempt && `Corrected: ${currentAttempt.corrected.slice(0, 1500)}\nReasons: ${currentAttempt.reasons.slice(0, 1500)}`,
      currentAttempt?.retryPrompt && `Follow-up prompt: ${currentAttempt.retryPrompt.slice(0, 500)}`,
      !retryAnswerIsEmpty && `Learner's follow-up answer: ${submittedRetryAnswer.slice(0, 1000)}`,
      currentAttempt?.retryCorrected && `Corrected follow-up: ${currentAttempt.retryCorrected.slice(0, 1000)}\nFollow-up reasons: ${currentAttempt.retryReasons.slice(0, 1000)}`,
    ].filter(Boolean).join("\n") : null);
    return () => setAssistantContext("practice", null);
  }, [activeTopic, submittedText, answerIsEmpty, currentAttempt, submittedRetryAnswer, retryAnswerIsEmpty]);
  const [checkingRetry, setCheckingRetry] = useState(false);
  const [showPrevious, setShowPrevious] = useState(false);
  const [keywordHintRevealed, setKeywordHintRevealed] = useState(false);
  const [usedKeywordHint, setUsedKeywordHint] = useState(false);
  const [peekedPrevious, setPeekedPrevious] = useState(false);
  const [retryKeywordHintRevealed, setRetryKeywordHintRevealed] = useState(false);
  const [retryUsedKeywordHint, setRetryUsedKeywordHint] = useState(false);
  // Toggle-on-demand translation of the topic prompt (same idea as
  // ReadingView's per-sentence translation reveal) — reset alongside the
  // rest of the round/topic UI state below.
  const [promptTranslationRevealed, setPromptTranslationRevealed] = useState(false);
  const [sourceTranslationRevealed, setSourceTranslationRevealed] = useState(false);
  const [extracted, setExtracted] = useState<{
    candidates: CardCandidate[];
    duplicateFlags: boolean[];
    priorities: Partial<Record<number, number>>;
  } | null>(null);
  const extractedCandidates = extracted?.candidates;
  const mistakeLanguage = activeTopic?.language || settings.activeLanguage;
  useEffect(() => {
    if (!extractedCandidates?.length) return;
    const controller = new AbortController();
    void scoreCardImportanceBatch(extractedCandidates, {
      context: () => ({ targetLanguage: mistakeLanguage, nativeLanguage: settings.nativeLanguage, source: "mistake" }),
      signal: controller.signal,
      onScore: (_, priority, index) => setExtracted((current) => current?.candidates === extractedCandidates
        ? { ...current, priorities: { ...current.priorities, [index]: priority } }
        : current),
    });
    return () => controller.abort();
  }, [extractedCandidates, mistakeLanguage, settings.nativeLanguage]);
  const boostedCardsByAttempt = useRef(new Map<string, Set<string>>());
  const [extracting, setExtracting] = useState(false);
  const [cardsAdded, setCardsAdded] = useState(0);
  // Background auto-extraction results (lib/autoExtract.ts), shown as a small
  // notice in place of the manual "extract cards" flow when
  // settings.autoExtractCards is on — see submitAttempt/checkRetryAnswer.
  const [autoAddedCards, setAutoAddedCards] = useState<Card[]>([]);
  const [autoAddedRetryCards, setAutoAddedRetryCards] = useState<Card[]>([]);
  // "Save corrected sentences as SRS cards" button state, kept separately for
  // the main feedback vs. the retry-check result (see saveSentenceCards*
  // below) — reset alongside the rest of the attempt state whenever a new
  // round/topic starts.
  const [savingSentenceCards, setSavingSentenceCards] = useState(false);
  const [sentenceCardsSaved, setSentenceCardsSaved] = useState(false);
  const [sentenceCardsSavedCount, setSentenceCardsSavedCount] = useState(0);
  const [savingRetrySentenceCards, setSavingRetrySentenceCards] = useState(false);
  const [retrySentenceCardsSaved, setRetrySentenceCardsSaved] = useState(false);
  const [retrySentenceCardsSavedCount, setRetrySentenceCardsSavedCount] = useState(0);
  const [error, setError] = useState("");

  // Kept in sync with the latest retryAnswer/currentAttempt so the unmount
  // cleanup below can flush the retry answer to storage even though effect
  // cleanups only see the closure from when the effect last ran (see #2 in
  // the task: onBlur alone can lose the answer if the view unmounts first).
  const retryAnswerRef = useRef(retryAnswer);
  const currentAttemptRef = useRef(currentAttempt);
  useLayoutEffect(() => {
    // Retain the sanitized answer even if a language change hides its topic.
    if (activeTopic) retryAnswerRef.current = submittedRetryAnswer;
  }, [activeTopic, submittedRetryAnswer]);
  useLayoutEffect(() => {
    currentAttemptRef.current = currentAttempt;
  }, [currentAttempt]);
  useEffect(
    () => () => {
      const attempt = currentAttemptRef.current;
      if (attempt) updateAttempt(attempt.id, { retryAnswer: retryAnswerRef.current });
    },
    [],
  );

  function flushRetryAnswer() {
    if (currentAttempt) updateAttempt(currentAttempt.id, { retryAnswer: retryAnswerRef.current });
  }

  function resetHints() {
    setKeywordHintRevealed(false);
    setUsedKeywordHint(false);
    setPeekedPrevious(false);
    setRetryKeywordHintRevealed(false);
    setRetryUsedKeywordHint(false);
  }

  function boostMistakeDuplicate(attemptId: string, cardId: string) {
    const boosted = boostedCardsByAttempt.current.get(attemptId) ?? new Set<string>();
    if (boosted.has(cardId) || !boostCardPriority(cardId, 0.2, { dueNow: true })) return;
    boosted.add(cardId);
    boostedCardsByAttempt.current.set(attemptId, boosted);
  }

  // Keyboard-only flow: focus the answer textarea the moment a fresh, empty
  // prompt appears (topic freshly chosen, or a new round started via
  // resetForNextRound) — but not on unrelated re-renders where the form was
  // already visible and the learner may have moved focus elsewhere.
  const answerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const showingAnswerForm = activeTopic !== null && round !== null && currentAttempt === null;
  useEffect(() => {
    if (showingAnswerForm) answerTextareaRef.current?.focus();
  }, [showingAnswerForm, activeTopicId, round]);

  // Once feedback arrives and a retry follow-up is offered, move focus there
  // too so the learner can go from reading the correction straight into the
  // retry without reaching for the mouse.
  const retryTextareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (currentAttempt?.retryPrompt) retryTextareaRef.current?.focus();
  }, [currentAttempt?.id]);

  function resetForNewTopic() {
    visibleSubmission.current = null;
    flushRetryAnswer();
    setActiveTopicId(null);
    setText("");
    setCurrentAttempt(null);
    setRetryAnswer("");
    setCheckingRetry(false);
    setExtracted(null);
    setCardsAdded(0);
    setAutoAddedCards([]);
    setAutoAddedRetryCards([]);
    setSavingSentenceCards(false);
    setSentenceCardsSaved(false);
    setSentenceCardsSavedCount(0);
    setSavingRetrySentenceCards(false);
    setRetrySentenceCardsSaved(false);
    setRetrySentenceCardsSavedCount(0);
    setShowPrevious(false);
    resetHints();
    setPromptTranslationRevealed(false);
    setSourceTranslationRevealed(false);
    setError("");
    setBatchGeneratedCount(0);
  }

  function startTopic(topicId: string) {
    // The chooser also appears when the study language changes, so don't
    // assume leaving the previous topic went through resetForNewTopic.
    resetForNewTopic();
    setActiveTopicId(topicId);
  }

  function resetForNextRound() {
    visibleSubmission.current = null;
    flushRetryAnswer();
    setText("");
    setCurrentAttempt(null);
    setRetryAnswer("");
    setCheckingRetry(false);
    setExtracted(null);
    setCardsAdded(0);
    setAutoAddedCards([]);
    setAutoAddedRetryCards([]);
    setSavingSentenceCards(false);
    setSentenceCardsSaved(false);
    setSentenceCardsSavedCount(0);
    setSavingRetrySentenceCards(false);
    setRetrySentenceCardsSaved(false);
    setRetrySentenceCardsSavedCount(0);
    setShowPrevious(false);
    resetHints();
    setError("");
    setBatchGeneratedCount(0);
  }

  function toggleTranslation() {
    setPromptTranslationRevealed((v) => !v);
  }

  async function generateTopic() {
    if (!canGenerateTopic) return;
    setError("");
    setGeneratingTopic(true);
    try {
      const recent = recentTopics(settings.activeLanguage);
      const suggestion = await requestTopicSuggestion({
        connection: topicConnection,
        kind: mode,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        recentTitles: recent.slice(0, 10).map((topic) => topic.title),
        reviewWords: dueCards(new Date(), settings.activeLanguage)
          .slice(0, MAX_REVIEW_WORDS_FOR_TOPIC)
          .map((c) => c.front),
        topicRequest: topicRequest.trim() || undefined,
        levelHint: levelInstruction(settings.activeLanguage),
      });
      const topic = addTopic({
        title: suggestion.title,
        prompt: suggestion.prompt,
        promptTranslation: suggestion.promptTranslation,
        intent: suggestion.intent,
        scene: suggestion.scene,
        keywords: suggestion.keywords,
        kind: suggestion.kind,
        sourceText: suggestion.sourceText,
        sourceTranslation: suggestion.sourceTranslation,
        custom: false,
        language: settings.activeLanguage,
      });
      startTopic(topic.id);
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-topic-generate-failed")));
    } finally {
      setGeneratingTopic(false);
    }
  }

  async function generateAllTopics() {
    if (!canGenerateTopic) return;
    setError("");
    setGeneratingAllTopics(true);
    try {
      const plan = await planTopicFanOut({
        connection: topicConnection,
        nativeLanguage: settings.nativeLanguage,
        candidateLanguages: settings.targetLanguages,
        recentTitlesByLanguage: Object.fromEntries(
          settings.targetLanguages.map((lang) => [lang, loadTopics(lang).slice(0, 10).map((t) => t.title)]),
        ),
        topicRequest: topicRequest.trim() || undefined,
      });
      const created = await Promise.all(
        plan.targets.map(async (lang) => {
          const recent = recentTopics(lang);
          const suggestion = await requestTopicSuggestion({
            connection: topicConnection,
            kind: mode,
            targetLanguage: lang,
            nativeLanguage: settings.nativeLanguage,
            recentTitles: recent.slice(0, 10).map((t) => t.title),
            theme: plan.theme,
            reviewWords: dueCards(new Date(), lang)
              .slice(0, MAX_REVIEW_WORDS_FOR_TOPIC)
              .map((c) => c.front),
            topicRequest: topicRequest.trim() || undefined,
            levelHint: levelInstruction(lang),
          });
          return addTopic({
            title: suggestion.title,
            prompt: suggestion.prompt,
            promptTranslation: suggestion.promptTranslation,
            intent: suggestion.intent,
            scene: suggestion.scene,
            keywords: suggestion.keywords,
            kind: suggestion.kind,
            sourceText: suggestion.sourceText,
            sourceTranslation: suggestion.sourceTranslation,
            custom: false,
            language: lang,
          });
        }),
      );
      setTopics(loadTopics(settings.activeLanguage));
      const preferred = created.find((t) => t.language === settings.activeLanguage) ?? created[0];
      if (preferred) startTopic(preferred.id);
      setBatchGeneratedCount(plan.targets.length);
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-topic-generate-failed")));
    } finally {
      setGeneratingAllTopics(false);
    }
  }

  const draftTitle = presentation?.title ?? customTitle;
  const draftText = presentation?.script ?? (mode === "condense" ? customSource : customPrompt);
  const canStartCustomTopic = Boolean(draftTitle.trim() && draftText.trim()) && !generatingTopic && !generatingAllTopics;

  function clearCustomForm() {
    if (presentation) onPresentationChange(undefined);
    setShowCustomForm(false);
    setCustomTitle("");
    setCustomPrompt("");
    setCustomSource("");
  }

  function addCustomTopic(event: Event) {
    event.preventDefault();
    if (!canStartCustomTopic) return;
    const language = presentation ? "English" : settings.activeLanguage;
    if (presentation && settings.activeLanguage !== language) addTargetLanguage(language);
    const topic = addTopic({
      title: draftTitle,
      prompt: presentation
        ? `${t("practice-presentation-instruction")}\n\n${draftText.trim()}`
        : mode === "condense" ? t("practice-condense-default-prompt") : customPrompt,
      custom: true,
      language,
      scene: "",
      kind: mode,
      ...(mode === "condense" ? { sourceText: customSource, sourceTranslation: "", intent: "summarize" } : {}),
    });
    setTopics(loadTopics(language));
    startTopic(topic.id);
    clearCustomForm();
  }

  async function submitAttempt(event: Event) {
    event.preventDefault();
    if (!activeTopic || round === null || answerIsEmpty || !canRequestFeedback || submitting) return;
    const submission = Symbol();
    visibleSubmission.current = submission;
    setError("");
    setAutoAddedCards([]);
    setPendingTopicIds((ids) => [...ids, activeTopic.id]);
    try {
      const feedback: FeedbackResult = await requestFeedback({
        connection: practiceConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        topicPrompt: activeTopic.prompt,
        intent: activeTopic.intent,
        scene: activeTopic.scene,
        kind: activeTopic.kind,
        sourceText: activeTopic.sourceText,
        userText: submittedText,
      });
      const attempt = addAttempt({
        topicId: activeTopic.id,
        round,
        original: submittedText,
        usedKeywordHint,
        peekedPrevious,
        intentAchieved: feedback.intentAchieved,
        corrected: feedback.corrected,
        correctedReading: feedback.correctedReading,
        correctedTranslation: feedback.correctedTranslation,
        reasons: feedback.reasons,
        retryPrompt: feedback.retryPrompt,
        retryKeywords: feedback.retryKeywords,
        retryPromptReading: feedback.retryPromptReading,
        retryPromptTranslation: feedback.retryPromptTranslation,
      });
      if (!activeTopic.intent && feedback.intent) updateTopic(activeTopic.id, { intent: feedback.intent });
      if (visibleSubmission.current === submission) setCurrentAttempt(attempt);
      recordOutputSample(settings.activeLanguage, submittedText, feedback.corrected);
      // Fire-and-forget: never blocks feedback rendering. Gates on
      // settings.autoExtractCards itself, so it's safe to always call.
      if (canGenerateCards) autoExtractMistakeCards({
        connection: cardsConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: submittedText,
        corrected: feedback.corrected,
        reasons: feedback.reasons,
        sourceTopicId: activeTopic.id,
        priority: mistakePriority(attempt.round),
        onDuplicate: (id) => boostMistakeDuplicate(attempt.id, id),
      }).then((added) => {
        if (visibleSubmission.current === submission && added.length > 0) setAutoAddedCards(added);
      });
    } catch (e) {
      if (visibleSubmission.current === submission) setError(localizeNetworkError(e, t("practice-feedback-failed")));
    } finally {
      setPendingTopicIds((ids) => ids.filter((id) => id !== activeTopic.id));
    }
  }

  function saveRetryAnswer() {
    flushRetryAnswer();
  }

  async function checkRetryAnswer() {
    if (!currentAttempt || retryAnswerIsEmpty || !canRequestFeedback) return;
    setError("");
    setAutoAddedRetryCards([]);
    setCheckingRetry(true);
    try {
      const result = await requestRetryFeedback({
        connection: practiceConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        topicPrompt: activeTopic?.prompt ?? "",
        intent: activeTopic?.intent ?? "",
        scene: activeTopic?.scene ?? "",
        kind: activeTopic?.kind,
        sourceText: activeTopic?.sourceText,
        retryPrompt: currentAttempt.retryPrompt,
        retryAnswer: submittedRetryAnswer,
      });
      updateAttempt(currentAttempt.id, {
        retryAnswer: submittedRetryAnswer,
        retryUsedKeywordHint,
        retryIntentAchieved: result.intentAchieved,
        retryCorrected: result.corrected,
        retryCorrectedReading: result.correctedReading,
        retryCorrectedTranslation: result.correctedTranslation,
        retryReasons: result.reasons,
      });
      setCurrentAttempt({
        ...currentAttempt,
        retryAnswer: submittedRetryAnswer,
        retryUsedKeywordHint,
        retryIntentAchieved: result.intentAchieved,
        retryCorrected: result.corrected,
        retryCorrectedReading: result.correctedReading,
        retryCorrectedTranslation: result.correctedTranslation,
        retryReasons: result.reasons,
      });
      recordOutputSample(settings.activeLanguage, submittedRetryAnswer, result.corrected);
      // Same fire-and-forget auto-extraction as submitAttempt, but only when
      // the retry actually needed a correction (a "" corrected means the
      // retry answer was already natural — nothing to extract).
      if (result.corrected.trim() && canGenerateCards) {
        autoExtractMistakeCards({
          connection: cardsConnection,
          targetLanguage: settings.activeLanguage,
          nativeLanguage: settings.nativeLanguage,
          original: submittedRetryAnswer,
          corrected: result.corrected,
          reasons: result.reasons,
          sourceTopicId: activeTopic?.id ?? null,
          priority: mistakePriority(currentAttempt.round),
          onDuplicate: (id) => boostMistakeDuplicate(currentAttempt.id, id),
        }).then((added) => {
          if (added.length > 0) setAutoAddedRetryCards(added);
        });
      }
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-retry-check-failed")));
    } finally {
      setCheckingRetry(false);
    }
  }

  // Saves the changed sentence(s) from the main feedback's original/corrected
  // pair as SRS sentence cards (see lib/sentenceCards.ts). Separate from the
  // mistake-word extraction flow below: this saves whole corrected sentences
  // (recalled from their translation in review), not word/meaning pairs.
  async function saveMainSentenceCards() {
    if (!currentAttempt || !activeTopic || !canGenerateCards) return;
    setError("");
    setSavingSentenceCards(true);
    try {
      const added = await saveSentenceCards({
        connection: cardsConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: currentAttempt.original,
        corrected: currentAttempt.corrected,
        sourceTopicId: activeTopic.id,
      });
      setSentenceCardsSaved(true);
      setSentenceCardsSavedCount(added.length);
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-save-sentence-failed")));
    } finally {
      setSavingSentenceCards(false);
    }
  }

  // Same as saveMainSentenceCards but scoped to the retry-check exchange
  // (retryAnswer/retryCorrected) — kept as separate state so the two buttons
  // save/disable independently.
  async function saveRetrySentenceCards() {
    if (!currentAttempt?.retryCorrected || !canGenerateCards) return;
    setError("");
    setSavingRetrySentenceCards(true);
    try {
      const added = await saveSentenceCards({
        connection: cardsConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: currentAttempt.retryAnswer,
        corrected: currentAttempt.retryCorrected,
        sourceTopicId: activeTopic?.id ?? null,
      });
      setRetrySentenceCardsSaved(true);
      setRetrySentenceCardsSavedCount(added.length);
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-save-sentence-failed")));
    } finally {
      setSavingRetrySentenceCards(false);
    }
  }

  async function extractCards() {
    if (!currentAttempt || !canGenerateCards) return;
    setError("");
    setExtracting(true);
    try {
      const found = await requestMistakeCards({
        connection: cardsConnection,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: currentAttempt.original,
        corrected: currentAttempt.corrected,
        reasons: currentAttempt.reasons,
      });
      const matches = matchMistakeCards(found, settings.activeLanguage);
      for (const id of matches) {
        if (id !== undefined) boostMistakeDuplicate(currentAttempt.id, id);
      }
      if (currentAttemptRef.current?.id === currentAttempt.id) {
        setExtracted({ candidates: found, duplicateFlags: matches.map((id) => id !== undefined), priorities: {} });
      }
    } catch (e) {
      setError(localizeNetworkError(e, t("practice-extract-failed")));
    } finally {
      setExtracting(false);
    }
  }

  function addSelectedCards(selected: CardCandidate[]) {
    if (!activeTopic || !currentAttempt || !extracted) return;
    for (const c of selected) {
      const score = extracted.priorities[extracted.candidates.indexOf(c)];
      const priority = score === undefined || currentAttempt.round >= 2
        ? Math.max(score ?? 0, mistakePriority(currentAttempt.round))
        : score;
      addCard({
        ...c,
        source: "mistake",
        sourceTopicId: activeTopic.id,
        language: activeTopic.language,
        priority,
        prioritySource: score === undefined ? "default" : "auto",
      });
    }
    setCardsAdded(selected.length);
    setExtracted(null);
  }

  const needsLlmSetup = activeTopic || presentation ? !canRequestFeedback : !canGenerateTopic;
  const setupNotice = (needsLlmSetup || sampleOpen) && (
    <section class="card-panel field-grid">
      <details key={t("practice-sample-original")} open={sampleOpen}>
        <summary>{t("practice-sample-start")}</summary>
        <div class="field-grid">
          <p>{t("practice-sample-original")}</p>
          <details open={sampleOpen}>
            <summary>{t("practice-sample-reveal")}</summary>
            <p><strong>{t("practice-sample-result")}</strong></p>
            <p ref={sampleCorrectionRef} tabIndex={-1}>{t("practice-sample-correction")}</p>
            <p>{t("practice-sample-explanation")}</p>
          </details>
        </div>
      </details>
      {!showOnboarding && (
        <>
          {needsLlmSetup && <p>{t("practice-llm-setup")}</p>}
          <div class="button-row">
            <button type="button" onClick={onOpenAiSettings}>{t("practice-open-settings")}</button>
          </div>
        </>
      )}
    </section>
  );

  if (!activeTopic) {
    const modeTopics = topics.filter((topic) => topic.kind === mode);
    const generating = generatingTopic || generatingAllTopics;
    const savedAttempts = presentation ? [] : loadAttempts();
    const startOfToday = new Date().setHours(0, 0, 0, 0);
    const retryTopics = presentation ? [] : topics.filter((topic) =>
      isNextDayRetryReady(attemptsForTopic(topic.id, savedAttempts).at(-1), startOfToday),
    );
    return (
      <div class="view-container practice-view">
        {setupNotice}
        {retryTopics.length > 0 && (
          <section class="card-panel">
            <h2>{t("practice-retry-ready-heading")}</h2>
            <ul class="topic-pick-list">
              {retryTopics.map((topic) => (
                <li key={topic.id}>
                  <button type="button" onClick={() => startTopic(topic.id)}>
                    {topic.title}
                    <span class="topic-resume-badge">{roundLabel(3)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section class="card-panel">
          {presentation ? <h2>{t("practice-presentation-heading")}</h2> : <>
            <div class="topic-header">
              <h2>{t("practice-choose-topic-heading")}</h2>
              {levelBand && (
                <span class="language-badge practice-level-badge">{t("practice-level-badge", { band: levelBand })}</span>
              )}
            </div>
            <div class="talk-mode-toggle" role="group" aria-label={t("practice-mode-label")}>
              <button type="button" aria-pressed={mode === "explain"} onClick={() => setMode("explain")} disabled={generating}>
                {t("practice-mode-explain")}
              </button>
              <button type="button" aria-pressed={mode === "condense"} onClick={() => setMode("condense")} disabled={generating}>
                {t("practice-mode-condense")}
              </button>
            </div>
            <p class="hint-text">{t(mode === "condense" ? "practice-mode-condense-hint" : "practice-choose-topic-hint")}</p>
            <p class="hint-text">{t("practice-level-hint")}</p>
            <div class="field-grid">
              <label>
                {t("practice-topic-request-label")}
                <input
                  type="text"
                  value={topicRequest}
                  onInput={(e) => setTopicRequest((e.target as HTMLInputElement).value)}
                  placeholder={t("practice-topic-request-placeholder")}
                />
              </label>
            </div>
            <div class="button-row">
              <button type="button" class="primary-button" onClick={generateTopic} disabled={!canGenerateTopic || generating}>
                <Sparkles size={16} />
                {generatingTopic ? t("practice-generating") : t("practice-suggest-topic")}
              </button>
              {settings.targetLanguages.length > 1 && (
                <button type="button" onClick={generateAllTopics} disabled={!canGenerateTopic || generating}>
                  {generatingAllTopics ? t("practice-generating") : t("practice-generate-all-topics")}
                </button>
              )}
              <button type="button" onClick={() => setShowCustomForm((v) => !v)}>
                {t("practice-enter-custom-topic")}
              </button>
            </div>
          </>}
          {(presentation || showCustomForm) && (
            <form class="field-grid" onSubmit={addCustomTopic}>
              <label>
                {t("practice-custom-title-label")}
                <input type="text" value={draftTitle} onInput={(e) => {
                  const title = e.currentTarget.value;
                  if (presentation) onPresentationChange({ ...presentation, title });
                  else setCustomTitle(title);
                }} />
              </label>
              {mode === "condense" ? (
                <label>
                  {t("practice-custom-source-label")}
                  <textarea value={customSource} onInput={(e) => setCustomSource((e.target as HTMLTextAreaElement).value)} placeholder={t("practice-custom-source-placeholder")} rows={5} />
                </label>
              ) : (
                <label>
                  {t(presentation ? "practice-presentation-script-label" : "practice-custom-prompt-label")}
                  <textarea value={draftText} onInput={(e) => {
                    const script = e.currentTarget.value;
                    if (presentation) onPresentationChange({ ...presentation, script });
                    else setCustomPrompt(script);
                  }} rows={presentation ? 8 : 3} />
                </label>
              )}
              <button type="submit" class="primary-button" disabled={!canStartCustomTopic}>
                {t("practice-start-with-topic")}
              </button>
              {presentation && <button type="button" onClick={clearCustomForm}>{t("practice-presentation-cancel")}</button>}
            </form>
          )}
          {error && <p class="error-text">{error}</p>}
        </section>

        {!presentation && modeTopics.length > 0 && (
          <section class="card-panel">
            <h2>{t("practice-past-topics-heading")}</h2>
            <ul class="topic-pick-list">
              {modeTopics.slice(0, 8).map((topic) => {
                // In-progress topics (some attempts recorded, rounds left)
                // get a resume badge so continuing is an offer, not a default.
                const resumeRound = attemptsForTopic(topic.id).length > 0 ? nextRoundFor(topic.id) : null;
                return (
                  <li key={topic.id}>
                    <button type="button" onClick={() => startTopic(topic.id)}>
                      {topic.title}
                      {resumeRound !== null && (
                        <span class="topic-resume-badge">
                          {t("practice-topic-resume-badge", { round: roundLabel(resumeRound) })}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    );
  }

  // Read-aloud target language for this topic's feedback text: the topic's
  // own language, falling back to the active study language for topics
  // saved before multi-language support existed (see types.ts Topic).
  const feedbackLanguage = activeTopic.language || settings.activeLanguage;

  // Round 3's submission makes nextRoundFor return null on the very next
  // render — keep showing the just-received feedback (currentAttempt) and
  // only switch to the all-done screen once nothing is being displayed.
  if (round === null && !currentAttempt) {
    return (
      <div class="view-container practice-view">
        <section class="card-panel">
          <h2>{activeTopic.title}</h2>
          <p class="hint-text status-ok">{t("practice-all-rounds-done-hint")}</p>
          <button type="button" class="primary-button" onClick={resetForNewTopic}>
            {t("practice-start-new-topic")}
          </button>
        </section>
      </div>
    );
  }

  return (
    <div class="view-container practice-view">
      {setupNotice}
      <section class="card-panel">
        <div class="topic-header">
          <h2>{activeTopic.title}</h2>
          <span class="topic-header-badges">
            {(currentAttempt !== null || round !== null) && (
              <span class="round-badge">{roundLabel(currentAttempt ? currentAttempt.round : (round as AttemptRound))}</span>
            )}
            {levelBand && (
              <span class="language-badge practice-level-badge">{t("practice-level-badge", { band: levelBand })}</span>
            )}
          </span>
        </div>
        {(activeTopic.intent || activeTopic.scene || activeTopic.kind === "condense") && (
          <div class="language-chip-list">
            {activeTopic.intent && <span class="language-badge">{t(intentLabelKey(activeTopic.intent))}</span>}
            {activeTopic.scene && <span class="language-badge">{t(sceneLabelKey(activeTopic.scene))}</span>}
            {activeTopic.kind === "condense" && <span class="language-badge">{t("practice-kind-condense")}</span>}
          </div>
        )}
        <p class="topic-prompt">
          {activeTopic.prompt}
          {speech.supported && (
            <button
              type="button"
              class="speak-button"
              onClick={() => speech.speak(activeTopic.prompt, feedbackLanguage, `${activeTopic.id}:prompt`)}
              disabled={speech.loadingId === `${activeTopic.id}:prompt`}
              aria-pressed={speech.speakingId === `${activeTopic.id}:prompt`}
              aria-label={
                speech.speakingId === `${activeTopic.id}:prompt` ? t("practice-speak-topic-stop") : t("practice-speak-topic")
              }
              title={speech.speakingId === `${activeTopic.id}:prompt` ? t("practice-speak-topic-stop") : t("practice-speak-topic")}
            >
              {speech.loadingId === `${activeTopic.id}:prompt` ? (
                <Loader2 size={14} class="speak-button-spin" />
              ) : speech.speakingId === `${activeTopic.id}:prompt` ? (
                <Square size={14} />
              ) : (
                <Volume2 size={14} />
              )}
            </button>
          )}
        </p>
        {activeTopic.promptTranslation && (
          <div class="practice-translation-row">
            <button
              type="button"
              class="link-button practice-translation-toggle"
              aria-expanded={promptTranslationRevealed}
              onClick={toggleTranslation}
            >
              {promptTranslationRevealed ? t("practice-translation-hide") : t("practice-translation-show")}
            </button>
            {promptTranslationRevealed && <p class="practice-translation">{activeTopic.promptTranslation}</p>}
          </div>
        )}
        {activeTopic.kind === "condense" && (
          <div class="practice-source-card">
            <div class="topic-header">
              <h3>{t("practice-source-heading")}</h3>
              {speech.supported && (
                <button
                  type="button"
                  class="speak-button"
                  onClick={() => speech.speak(activeTopic.sourceText, feedbackLanguage, `${activeTopic.id}:source`)}
                  disabled={speech.loadingId === `${activeTopic.id}:source`}
                  aria-pressed={speech.speakingId === `${activeTopic.id}:source`}
                  aria-label={speech.speakingId === `${activeTopic.id}:source` ? t("practice-speak-topic-stop") : t("practice-speak-source")}
                  title={speech.speakingId === `${activeTopic.id}:source` ? t("practice-speak-topic-stop") : t("practice-speak-source")}
                >
                  {speech.loadingId === `${activeTopic.id}:source` ? (
                    <Loader2 size={14} class="speak-button-spin" />
                  ) : speech.speakingId === `${activeTopic.id}:source` ? (
                    <Square size={14} />
                  ) : (
                    <Volume2 size={14} />
                  )}
                </button>
              )}
            </div>
            <p>{activeTopic.sourceText}</p>
            {activeTopic.sourceTranslation && (
              <div class="practice-translation-row">
                <button
                  type="button"
                  class="link-button practice-translation-toggle"
                  aria-expanded={sourceTranslationRevealed}
                  onClick={() => setSourceTranslationRevealed((v) => !v)}
                >
                  {sourceTranslationRevealed ? t("practice-translation-hide") : t("practice-translation-show")}
                </button>
                {sourceTranslationRevealed && <p class="practice-translation">{activeTopic.sourceTranslation}</p>}
              </div>
            )}
          </div>
        )}
        {speech.speechError && <p class="speak-error">{speech.speechError}</p>}
        {showingAnswerForm && (
          <KeywordHint
            keywords={activeTopic.keywords}
            revealed={keywordHintRevealed}
            disabled={submitting}
            onToggle={() => {
              if (!keywordHintRevealed) setUsedKeywordHint(true);
              setKeywordHintRevealed(!keywordHintRevealed);
            }}
          />
        )}
        {batchGeneratedCount > 0 && (
          <p class="hint-text status-ok">{t("practice-batch-generated", { count: batchGeneratedCount })}</p>
        )}

        {previousAttempt && (
          <div class="previous-attempt">
            {showingAnswerForm && <p class="hint-text">{t("practice-previous-recall-hint")}</p>}
            <button
              type="button"
              class="link-button"
              aria-expanded={showPrevious}
              disabled={showingAnswerForm && submitting}
              onClick={() => {
                if (!showPrevious && showingAnswerForm) setPeekedPrevious(true);
                setShowPrevious(!showPrevious);
              }}
            >
              {showPrevious ? t("practice-hide-previous") : t("practice-show-previous")}
            </button>
            {showPrevious && (
              <FeedbackPanel
                key={previousAttempt.id}
                original={previousAttempt.original}
                corrected={previousAttempt.corrected}
                correctedReading={previousAttempt.correctedReading}
                correctedTranslation={previousAttempt.correctedTranslation}
                reasons={previousAttempt.reasons}
                retryPrompt={previousAttempt.retryPrompt}
                retryPromptReading={previousAttempt.retryPromptReading}
                retryPromptTranslation={previousAttempt.retryPromptTranslation}
                language={feedbackLanguage}
              />
            )}
          </div>
        )}

        {!currentAttempt ? (
          <form onSubmit={submitAttempt}>
            <textarea
              ref={answerTextareaRef}
              class="practice-textarea"
              value={text}
              onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
              onFocus={condense ? (e) => seedBulletInput(e.currentTarget, setText) : undefined}
              onKeyDown={(e) => {
                if (condense && (e.isComposing || e.keyCode === 229)) return;
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canRequestFeedback && !submitting && !answerIsEmpty) {
                  e.preventDefault();
                  submitAttempt(e);
                } else if (condense) handleBulletEnter(e, e.currentTarget, setText);
              }}
              rows={6}
              placeholder={activeTopic.kind === "condense" ? t("practice-condense-placeholder") : t("practice-write-placeholder", { language: languageDisplayName(settings.activeLanguage) })}
            />
            <div class="button-row">
              <button type="submit" class="primary-button" disabled={!canRequestFeedback || submitting || answerIsEmpty}>
                {submitting ? (
                  t("practice-submitting")
                ) : (
                  <>
                    {t("practice-request-feedback")} <kbd class="kbd">Ctrl</kbd>+<kbd class="kbd">Enter</kbd>
                  </>
                )}
              </button>
              <button type="button" onClick={resetForNewTopic}>
                {t("practice-different-topic")}
              </button>
            </div>
            {error && <p class="error-text">{error}</p>}
          </form>
        ) : (
          <>
            <IntentResult
              intent={activeTopic.intent}
              achievement={currentAttempt.intentAchieved}
              unaided={!currentAttempt.usedKeywordHint && !currentAttempt.peekedPrevious}
            />
            <FeedbackPanel
              original={currentAttempt.original}
              corrected={currentAttempt.corrected}
              correctedReading={currentAttempt.correctedReading}
              correctedTranslation={currentAttempt.correctedTranslation}
              reasons={currentAttempt.reasons}
              retryPrompt={currentAttempt.retryPrompt}
              retryPromptReading={currentAttempt.retryPromptReading}
              language={feedbackLanguage}
              showRetryPrompt={false}
            />

            {autoAddedCards.length > 0 && (
              <p class="hint-text status-ok">
                {t("practice-auto-cards-added", {
                  count: autoAddedCards.length,
                  fronts: autoAddedCards.map((c) => c.front).join(", "),
                })}
              </p>
            )}

            <SpellingDrill
              key={currentAttempt.id}
              words={misspelledWords(currentAttempt.original, currentAttempt.corrected)}
              sentences={correctedSentences(currentAttempt.original, currentAttempt.corrected)}
            />

            {changedCorrectedSentences(currentAttempt.original, currentAttempt.corrected).length > 0 &&
              (!sentenceCardsSaved ? (
                <div class="button-row">
                  <button type="button" onClick={saveMainSentenceCards} disabled={!canGenerateCards || savingSentenceCards}>
                    <Save size={16} />
                    {savingSentenceCards ? t("practice-saving-sentence-cards") : t("practice-save-sentence-cards")}
                  </button>
                </div>
              ) : (
                <p class={sentenceCardsSavedCount > 0 ? "hint-text status-ok" : "hint-text"}>
                  {sentenceCardsSavedCount > 0
                    ? t("practice-sentence-cards-saved", { count: sentenceCardsSavedCount })
                    : t("practice-sentence-cards-duplicate")}
                </p>
              ))}

            {/* Manual extraction is the fallback for when auto-extraction
                (above) is off — see lib/autoExtract.ts / settings.autoExtractCards. */}
            {!settings.autoExtractCards && (
              <>
                {extracted === null ? (
                  <div class="button-row">
                    <button type="button" onClick={extractCards} disabled={!canGenerateCards || extracting}>
                      {extracting ? t("practice-extracting") : t("practice-extract-cards")}
                    </button>
                  </div>
                ) : extracted.candidates.length > 0 ? (
                  <MistakeCardPicker
                    candidates={extracted.candidates}
                    duplicateFlags={extracted.duplicateFlags}
                    priorities={extracted.priorities}
                    onAdd={addSelectedCards}
                    onClose={() => setExtracted(null)}
                  />
                ) : (
                  <p class="hint-text">{t("practice-no-cards-found")}</p>
                )}
                {cardsAdded > 0 && <p class="hint-text status-ok">{t("practice-cards-added", { count: cardsAdded })}</p>}
              </>
            )}

            {currentAttempt.retryPrompt && (
              <div class="retry-block">
                <RetryPromptField
                  retryPrompt={currentAttempt.retryPrompt}
                  retryPromptReading={currentAttempt.retryPromptReading}
                  retryPromptTranslation={currentAttempt.retryPromptTranslation}
                  language={feedbackLanguage}
                />
                <KeywordHint
                  keywords={currentAttempt.retryKeywords}
                  revealed={retryKeywordHintRevealed}
                  disabled={checkingRetry}
                  onToggle={() => {
                    if (!retryKeywordHintRevealed) setRetryUsedKeywordHint(true);
                    setRetryKeywordHintRevealed(!retryKeywordHintRevealed);
                  }}
                />
                <textarea
                  ref={retryTextareaRef}
                  class="practice-textarea"
                  value={retryAnswer}
                  onInput={(e) => setRetryAnswer((e.target as HTMLTextAreaElement).value)}
                  onFocus={condense ? (e) => seedBulletInput(e.currentTarget, setRetryAnswer) : undefined}
                  onBlur={saveRetryAnswer}
                  onKeyDown={(e) => {
                    if (condense && (e.isComposing || e.keyCode === 229)) return;
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canRequestFeedback && !checkingRetry && !retryAnswerIsEmpty) {
                      e.preventDefault();
                      checkRetryAnswer();
                    } else if (condense) handleBulletEnter(e, e.currentTarget, setRetryAnswer);
                  }}
                  rows={3}
                  placeholder={activeTopic.kind === "condense" ? t("practice-condense-placeholder") : t("practice-retry-placeholder")}
                />
                <div class="button-row">
                  <button type="button" onClick={checkRetryAnswer} disabled={!canRequestFeedback || checkingRetry || retryAnswerIsEmpty}>
                    {checkingRetry ? (
                      t("practice-retry-checking")
                    ) : (
                      <>
                        {t("practice-retry-check")} <kbd class="kbd">Ctrl</kbd>+<kbd class="kbd">Enter</kbd>
                      </>
                    )}
                  </button>
                </div>
                {currentAttempt.retryCorrected && (
                  <>
                    {submittedRetryAnswer === currentAttempt.retryAnswer && (
                      <IntentResult
                        intent={activeTopic.intent}
                        achievement={currentAttempt.retryIntentAchieved}
                        unaided={!currentAttempt.retryUsedKeywordHint}
                      />
                    )}
                    <RetryCheckResult
                      retryAnswer={currentAttempt.retryAnswer}
                      retryCorrected={currentAttempt.retryCorrected}
                      retryCorrectedReading={currentAttempt.retryCorrectedReading}
                      retryCorrectedTranslation={currentAttempt.retryCorrectedTranslation}
                      retryReasons={currentAttempt.retryReasons}
                      language={feedbackLanguage}
                      showReadingAids={settings.showReadingAids}
                    />
                    <SpellingDrill
                      key={`${currentAttempt.id}:retry`}
                      words={misspelledWords(currentAttempt.retryAnswer, currentAttempt.retryCorrected)}
                      sentences={correctedSentences(currentAttempt.retryAnswer, currentAttempt.retryCorrected)}
                    />
                    {changedCorrectedSentences(currentAttempt.retryAnswer, currentAttempt.retryCorrected).length > 0 &&
                      (!retrySentenceCardsSaved ? (
                        <div class="button-row">
                          <button type="button" onClick={saveRetrySentenceCards} disabled={!canGenerateCards || savingRetrySentenceCards}>
                            <Save size={16} />
                            {savingRetrySentenceCards
                              ? t("practice-saving-sentence-cards")
                              : t("practice-save-sentence-cards")}
                          </button>
                        </div>
                      ) : (
                        <p class={retrySentenceCardsSavedCount > 0 ? "hint-text status-ok" : "hint-text"}>
                          {retrySentenceCardsSavedCount > 0
                            ? t("practice-sentence-cards-saved", { count: retrySentenceCardsSavedCount })
                            : t("practice-sentence-cards-duplicate")}
                        </p>
                      ))}
                  </>
                )}
                {autoAddedRetryCards.length > 0 && (
                  <p class="hint-text status-ok">
                    {t("practice-auto-cards-added", {
                      count: autoAddedRetryCards.length,
                      fronts: autoAddedRetryCards.map((c) => c.front).join(", "),
                    })}
                  </p>
                )}
              </div>
            )}

            {error && <p class="error-text">{error}</p>}

            <div class="button-row">
              {nextRoundFor(activeTopic.id) !== null ? (
                <button type="button" class="primary-button" onClick={resetForNextRound}>
                  {t("practice-next-round")}
                </button>
              ) : (
                <p class="hint-text status-ok">{t("practice-all-rounds-complete")}</p>
              )}
              <button type="button" onClick={resetForNewTopic}>
                {t("practice-start-new-topic")}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
