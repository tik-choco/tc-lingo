// 会話 (Talk) tab: meaningful, multi-turn dialogue with corrective feedback —
// the やり取り (interaction) leg of CLAUDE.md's core loop, distinct from
// 練習's one-shot topic writing. No session: pick from past conversations or
// start a fresh AI-invented scenario. Active session: a chat log (assistant
// bubbles left, learner bubbles right) with a per-turn correction (expanded by
// default, collapsible), plus a composer (Ctrl+Enter submits, matching PracticeView's
// convention). Every corrected reply also fires lib/autoExtract.ts's
// background mistake-card extraction (settings.autoExtractCards) and feeds
// lib/level.ts's per-language proficiency estimate. Ending a session offers
// turning any corrected learner lines into review cards via the same
// MistakeCardPicker flow as PracticeView — shown only when auto-extraction
// is off, since it would otherwise duplicate the background flow. The most
// recent learner+assistant exchange (only) can be edited in place — the
// learner retypes their line, the old pair is dropped, and a fresh
// reply replaces it, so the log always reads as one
// coherent conversation rather than gaining visible "redo" branches.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { setAssistantContext } from "../lib/assistantContext";
import { Loader2, MessageCircle, Pencil, Send, Square, Trash2, Volume2 } from "lucide-preact";
import type { Card, ConversationMode, ConversationSession, ConversationTurn } from "../types";
import type { ConversationReplyResult } from "../lib/conversation";
import type { InquiryReplyResult } from "../lib/inquiry";
import type { AnswerReplyResult } from "../lib/answerPractice";
import type { LlmConnection } from "../lib/llmConnection";
import {
  addConversation,
  deleteConversation,
  loadConversations,
  newTurn,
  requestConversationReply,
  requestConversationStart,
  revealedFactIds,
  subscribeConversations,
  updateConversation,
} from "../lib/conversation";
import { isInquiryClarification, requestInquiryReply, requestInquiryStart } from "../lib/inquiry";
import { requestAnswerReply, requestAnswerStart, shouldFinishAnswerPractice } from "../lib/answerPractice";
import { addCard } from "../lib/cards";
import { autoExtractMistakeCards } from "../lib/autoExtract";
import { effectiveBand, recordOutputSample, subscribeLevels } from "../lib/level";
import { loadSettings, subscribeSettings } from "../lib/settings";
import { useLlmConnection } from "../hooks/useLlmConnection";
import { connectionForTask } from "../lib/llmConnection";
import { useSpeech } from "../hooks/useSpeech";
import { requestMistakeCards } from "../lib/llm";
import { localizeNetworkError } from "../lib/network";
import { changedCorrectedSentences, saveSentenceCards } from "../lib/sentenceCards";
import type { CardCandidate } from "../lib/parse";
import { MistakeCardPicker } from "../components/MistakeCardPicker";
import { InquiryDebrief } from "../components/InquiryDebrief";
import { InquiryPanel } from "../components/InquiryPanel";
import { AnswerPracticeDebrief, AnswerPracticePanel } from "../components/AnswerPracticePanel";
import { scoreSavedCards } from "../lib/decision";
import { SpellingDrill } from "../components/SpellingDrill";
import { diffWords } from "../lib/diff";
import { languageDisplayName } from "../lib/languages";
import { correctedSentences, misspelledWords } from "../lib/spelling";
import { t } from "../i18n";
import "../styles/talk.css";

/** Per-turn status of the "save corrected sentence(s) as SRS cards" action
 * (see lib/sentenceCards.ts), keyed by learner turn id in TalkView's
 * sentenceCardsByTurn state. Absent = not yet attempted (show the button). */
type SentenceCardsSaveState = { kind: "saving" } | { kind: "saved"; count: number } | { kind: "error"; message: string };

function TalkTranslation({ text, revealed, onToggle }: { text: string; revealed: boolean; onToggle: () => void }) {
  if (!text) return null;
  return (
    <div class="talk-bubble-translation-row">
      <button type="button" class="link-button talk-bubble-translation-toggle" aria-expanded={revealed} onClick={onToggle}>
        {revealed ? t("talk-translation-hide") : t("talk-translation-show")}
      </button>
      {revealed && <p class="talk-bubble-translation">{text}</p>}
    </div>
  );
}

/** Collapsible correction shown under a learner bubble that had something to fix. Reuses
 * lib/diff.ts's word diff the same way FeedbackPanel does, just scoped
 * to one turn, so a corrected reply is visible without an extra click while
 * the log still reads as a conversation rather than a stack of feedback
 * panels. `autoAdded`, when non-empty, is the auto-extraction notice for this
 * turn (see TalkView's autoAddedByTurn), shown when the correction is open or
 * the session uses free conversation mode.
 * `sentenceCardsState`/`onSaveSentenceCards`/`canSaveSentenceCards` drive the
 * "save corrected sentence(s) as SRS cards" affordance — shown only when
 * lib/sentenceCards.ts's changedCorrectedSentences() finds at least one
 * changed sentence, since an unchanged correction has nothing new to save.
 * A separate, opt-in "type to practice" toggle (own local state, collapsed
 * by default so the log doesn't balloon) reuses PracticeView's SpellingDrill
 * with lib/spelling.ts's misspelledWords()/correctedSentences() — hidden
 * entirely when there's nothing worth typing. `speech`/`language`/`turnId`
 * add a read-aloud button for the corrected text (same pattern as
 * FeedbackPanel's corrected field); `speech` is passed down from TalkBubble
 * rather than a fresh useSpeech() call here, since it's the single shared
 * controller for the whole log (see the comment above TalkBubble).
 * `correctedReading`/`showReadingAids` render the always-visible reading aid
 * (e.g. pinyin — see lib/languages.ts readingAid) under the corrected text,
 * gated by settings.showReadingAids the same way TalkBubble gates the
 * assistant line's reading. */
function TalkCorrection({
  original,
  corrected,
  correctedReading,
  correctedTranslation,
  reasons,
  autoAdded,
  sentenceCardsState,
  onSaveSentenceCards,
  canSaveSentenceCards,
  speech,
  language,
  turnId,
  showReadingAids,
  translationRevealed,
  onToggleTranslation,
  inquiry,
}: {
  original: string;
  corrected: string;
  correctedReading: string;
  correctedTranslation: string;
  reasons: string;
  autoAdded?: Card[];
  sentenceCardsState?: SentenceCardsSaveState;
  onSaveSentenceCards: () => void;
  canSaveSentenceCards: boolean;
  speech: ReturnType<typeof useSpeech>;
  language: string;
  turnId: string;
  showReadingAids: boolean;
  translationRevealed: boolean;
  onToggleTranslation: () => void;
  inquiry: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const [typingPractice, setTypingPractice] = useState(false);
  const showActions = expanded;
  const chunks = diffWords(original, corrected);
  const changedSentences = changedCorrectedSentences(original, corrected);
  // Typing-practice material for this turn's correction (see
  // lib/spelling.ts, reused from the 練習 tab's SpellingDrill). Computed once
  // here so the toggle button can hide itself when there's nothing to type
  // (original/corrected are effectively identical).
  const practiceWords = misspelledWords(original, corrected);
  const practiceSentences = correctedSentences(original, corrected);
  const hasTypingPractice = practiceWords.length + practiceSentences.length > 0;
  const speakId = `${turnId}-corrected`;
  const speaking = speech.speakingId === speakId;
  const loading = speech.loadingId === speakId;
  return (
    <div class="talk-correction">
      <button type="button" class="link-button talk-correction-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        {expanded ? t(inquiry ? "talk-inquiry-correction-close" : "talk-correction-hide") : t("talk-correction-show")}
      </button>
      {expanded && (
        <div class="talk-correction-body">
          {speech.supported && (
            <div class="talk-correction-speak-row">
              <button
                type="button"
                class="speak-button"
                onClick={() => speech.speak(corrected, language, speakId)}
                disabled={loading}
                aria-pressed={speaking}
                aria-label={speaking ? t("talk-speak-corrected-stop") : t("talk-speak-corrected")}
                title={speaking ? t("talk-speak-corrected-stop") : t("talk-speak-corrected")}
              >
                {loading ? <Loader2 size={14} class="speak-button-spin" /> : speaking ? <Square size={14} /> : <Volume2 size={14} />}
              </button>
            </div>
          )}
          <p class="feedback-diff">
            {chunks.filter((chunk) => chunk.op !== "removed").map((chunk, i) => (
              <span key={i} class={chunk.op === "same" ? undefined : `diff-${chunk.op}`}>
                {chunk.text}
              </span>
            ))}
          </p>
          {showReadingAids && correctedReading && <p class="reading-aid">{correctedReading}</p>}
          <TalkTranslation text={correctedTranslation} revealed={translationRevealed} onToggle={onToggleTranslation} />
          {reasons && <p class="talk-correction-reasons">{reasons}</p>}
        </div>
      )}
      {showActions && autoAdded && autoAdded.length > 0 && (
        <p class="talk-correction-auto-added">
          {t("talk-auto-cards-added", { count: autoAdded.length })}
          <br />
          {autoAdded.map((c) => c.front).join(", ")}
        </p>
      )}
      {showActions && hasTypingPractice && (
        <div class="talk-typing-practice">
          <button
            type="button"
            class="link-button talk-typing-practice-toggle"
            onClick={() => setTypingPractice((v) => !v)}
          >
            {typingPractice ? t("talk-typing-practice-hide") : t("talk-typing-practice-show")}
          </button>
          {typingPractice && <SpellingDrill words={practiceWords} sentences={practiceSentences} />}
        </div>
      )}
      {showActions && changedSentences.length > 0 && (
        <div class="talk-sentence-cards">
          {!sentenceCardsState || sentenceCardsState.kind === "error" ? (
            <>
              <button
                type="button"
                class="link-button talk-sentence-cards-save"
                onClick={onSaveSentenceCards}
                disabled={!canSaveSentenceCards}
              >
                {t("talk-save-sentence-cards")}
              </button>
              {sentenceCardsState?.kind === "error" && <p class="error-text talk-sentence-cards-error">{sentenceCardsState.message}</p>}
            </>
          ) : sentenceCardsState.kind === "saving" ? (
            <p class="hint-text talk-sentence-cards-status">{t("talk-saving-sentence-cards")}</p>
          ) : (
            <p class="hint-text status-ok talk-sentence-cards-status">
              {sentenceCardsState.count > 0
                ? t("talk-sentence-cards-saved", { count: sentenceCardsState.count })
                : t("talk-sentence-cards-duplicate")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** `speech` is a single controller instance shared by every bubble in the
 * log (lifted to TalkView) rather than one useSpeech() per bubble — the
 * underlying Web Speech API is a single global queue, so independent
 * per-bubble instances would fight over playback and lose track of each
 * other's state. Each bubble just uses its own turn id as the toggle key. */
function TalkBubble({
  turn,
  inquiry,
  answer,
  language,
  speech,
  autoAdded,
  sentenceCardsState,
  onSaveSentenceCards,
  canSaveSentenceCards,
  showReadingAids,
  translationRevealed,
  onToggleTranslation,
  canEdit,
  editing,
  editText,
  onEditTextChange,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  editSubmitting,
  editError,
}: {
  turn: ConversationTurn;
  inquiry: boolean;
  answer: boolean;
  language: string;
  speech: ReturnType<typeof useSpeech>;
  autoAdded?: Card[];
  sentenceCardsState?: SentenceCardsSaveState;
  onSaveSentenceCards: () => void;
  canSaveSentenceCards: boolean;
  showReadingAids: boolean;
  translationRevealed: boolean;
  onToggleTranslation: () => void;
  canEdit: boolean;
  editing: boolean;
  editText: string;
  onEditTextChange: (value: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSubmitEdit: (event: Event) => void;
  editSubmitting: boolean;
  editError: string;
}) {
  const speaking = speech.speakingId === turn.id;
  const loading = speech.loadingId === turn.id;
  const suggestionSpeakId = `${turn.id}-suggestion`;
  const suggestionSpeaking = speech.speakingId === suggestionSpeakId;
  const suggestionLoading = speech.loadingId === suggestionSpeakId;
  return (
    <div class={`talk-bubble talk-bubble-${turn.role}`}>
      {editing ? (
        <form class="talk-edit-form" onSubmit={onSubmitEdit}>
          <textarea
            class="practice-textarea"
            value={editText}
            onInput={(e) => onEditTextChange((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !editSubmitting && editText.trim()) {
                e.preventDefault();
                onSubmitEdit(e);
              }
            }}
            rows={3}
          />
          <div class="button-row">
            <button type="submit" class="primary-button" disabled={editSubmitting || !editText.trim()}>
              <Send size={16} />
              {editSubmitting ? t("talk-sending") : t("talk-edit-resend")}
            </button>
            <button type="button" onClick={onCancelEdit} disabled={editSubmitting}>
              {t("talk-edit-cancel")}
            </button>
          </div>
          {editError && <p class="error-text">{editError}</p>}
        </form>
      ) : (
        <p class="talk-bubble-text">{turn.text}</p>
      )}
      {turn.role === "assistant" && showReadingAids && turn.reading && <p class="reading-aid">{turn.reading}</p>}
      {turn.role === "assistant" && (
        <TalkTranslation text={turn.translation} revealed={translationRevealed} onToggle={onToggleTranslation} />
      )}
      {turn.role === "assistant" && speech.supported && (
        <div class="talk-bubble-actions">
          <button
            type="button"
            class="speak-button"
            onClick={() => speech.speak(turn.text, language, turn.id)}
            disabled={loading}
            aria-pressed={speaking}
            aria-label={speaking ? t("talk-speak-stop") : t("talk-speak")}
            title={speaking ? t("talk-speak-stop") : t("talk-speak")}
          >
            {loading ? <Loader2 size={14} class="speak-button-spin" /> : speaking ? <Square size={14} /> : <Volume2 size={14} />}
          </button>
        </div>
      )}
      {turn.role === "learner" && canEdit && !editing && (
        <div class="talk-bubble-actions">
          <button type="button" class="link-button talk-edit-toggle" onClick={onStartEdit}>
            <Pencil size={14} /> {t("talk-edit-button")}
          </button>
        </div>
      )}
      {inquiry && !editing && isInquiryClarification(turn) && (
        turn.unclearReason ? (
          <details class="talk-inquiry-clarification">
            <summary class="talk-inquiry-badge">{t("talk-inquiry-asked-back")}</summary>
            <p class="hint-text">{turn.unclearReason}</p>
          </details>
        ) : <span class="talk-inquiry-badge">{t("talk-inquiry-asked-back")}</span>
      )}
      {answer && turn.role === "learner" && !editing && (
        <>
          {turn.answerQuality && (
            <span class={`talk-inquiry-badge talk-answer-quality-${turn.answerQuality}`}>
              {t(`talk-answer-quality-${turn.answerQuality}`)}
            </span>
          )}
          {turn.answerQuality !== "full" && turn.unclearReason && <p class="hint-text">{turn.unclearReason}</p>}
        </>
      )}
      {turn.role === "learner" && turn.corrected && !editing && (
        <TalkCorrection
          inquiry={inquiry}
          original={turn.text}
          corrected={turn.corrected}
          correctedReading={turn.correctedReading}
          correctedTranslation={turn.correctedTranslation}
          reasons={turn.reasons}
          autoAdded={autoAdded}
          sentenceCardsState={sentenceCardsState}
          onSaveSentenceCards={onSaveSentenceCards}
          canSaveSentenceCards={canSaveSentenceCards}
          speech={speech}
          language={language}
          turnId={turn.id}
          showReadingAids={showReadingAids}
          translationRevealed={translationRevealed}
          onToggleTranslation={onToggleTranslation}
        />
      )}
      {turn.role === "learner" && !turn.corrected && turn.suggestion && !editing && (
        <div class="talk-suggestion">
          <div class="talk-suggestion-header">
            <p class="talk-suggestion-title">{t("talk-suggestion-heading")}</p>
            {speech.supported && (
              <button
                type="button"
                class="speak-button"
                onClick={() => speech.speak(turn.suggestion, language, suggestionSpeakId)}
                disabled={suggestionLoading}
                aria-pressed={suggestionSpeaking}
                aria-label={suggestionSpeaking ? t("talk-speak-stop") : t("talk-speak-suggestion")}
                title={suggestionSpeaking ? t("talk-speak-stop") : t("talk-speak-suggestion")}
              >
                {suggestionLoading ? <Loader2 size={14} class="speak-button-spin" /> : suggestionSpeaking ? <Square size={14} /> : <Volume2 size={14} />}
              </button>
            )}
          </div>
          <p class="talk-bubble-text">{turn.suggestion}</p>
          {showReadingAids && turn.suggestionReading && <p class="reading-aid">{turn.suggestionReading}</p>}
          {turn.suggestionReason && <p class="talk-correction-reasons">{turn.suggestionReason}</p>}
          <TalkTranslation text={turn.suggestionTranslation} revealed={translationRevealed} onToggle={onToggleTranslation} />
        </div>
      )}
    </div>
  );
}

export function TalkView() {
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);
  const { connection } = useLlmConnection("conversation");
  const cardsConnection = connectionForTask("cards");
  const speech = useSpeech();

  const [sessions, setSessions] = useState<ConversationSession[]>(() => loadConversations(settings.activeLanguage));
  useEffect(() => subscribeConversations(() => setSessions(loadConversations(loadSettings().activeLanguage))), []);
  useEffect(() => setSessions(loadConversations(settings.activeLanguage)), [settings.activeLanguage]);

  /** Estimated CEFR band for the active language, "" while unknown (see
   * lib/level.ts) — shown as a small chip next to the start button so the
   * learner sees what difficulty the conversation partner will target
   * (mirrors ReadingView's levelBand). */
  const [levelBand, setLevelBand] = useState(() => effectiveBand(settings.activeLanguage));
  useEffect(() => subscribeLevels(() => setLevelBand(effectiveBand(loadSettings().activeLanguage))), []);
  useEffect(() => setLevelBand(effectiveBand(settings.activeLanguage)), [settings.activeLanguage]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const activeSession = sessions.find((s) => s.id === activeId) ?? null;
  const sessionLanguage = activeSession ? activeSession.language || settings.activeLanguage : settings.activeLanguage;

  useLayoutEffect(() => {
    setAssistantContext("talk", activeSession ? [
      `Scenario: ${activeSession.title.slice(0, 300)}\n${activeSession.scenario.slice(0, 1000)}`,
      ...activeSession.turns.slice(-4).map((turn) => `${turn.role}: ${turn.text.slice(0, 500)}`),
    ].join("\n") : null);
    return () => setAssistantContext("talk", null);
  }, [activeSession]);

  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [topicRequest, setTopicRequest] = useState("");
  const [mode, setMode] = useState<ConversationMode>("free");

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");

  // "Edit + resend" state for the last learner+assistant exchange (see
  // editableTurnId / submitEdit below) — independent of the composer's
  // text/sending/sendError above, since the two forms are mutually exclusive
  // (the composer is hidden while an edit is in progress).
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState("");

  const [candidates, setCandidates] = useState<CardCandidate[] | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState("");
  const [cardsAdded, setCardsAdded] = useState(0);

  // Background auto-extraction notices, keyed by the learner turn id they
  // belong to. Populated fire-and-forget from sendMessage once
  // autoExtractMistakeCards resolves — never persisted, and never blocks the
  // chat flow or the typing indicator.
  const [autoAddedByTurn, setAutoAddedByTurn] = useState<Record<string, Card[]>>({});

  // "Save corrected sentence(s) as SRS cards" status per learner turn id
  // (see TalkCorrection / lib/sentenceCards.ts) — manual, learner-triggered,
  // independent of the background auto-extraction above.
  const [sentenceCardsByTurn, setSentenceCardsByTurn] = useState<Record<string, SentenceCardsSaveState>>({});

  // Which assistant turns currently have their translation revealed (same
  // toggle-per-line idea as ReadingView's revealedSentences), keyed by turn id.
  const [revealedTranslations, setRevealedTranslations] = useState<Set<string>>(new Set());
  function toggleTranslation(turnId: string) {
    setRevealedTranslations((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }

  const composerRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (activeSession && !activeSession.endedAt) composerRef.current?.focus();
  }, [activeSession?.id]);

  function resetSessionUiState() {
    setText("");
    setSendError("");
    setCandidates(null);
    setExtractError("");
    setCardsAdded(0);
    setAutoAddedByTurn({});
    setSentenceCardsByTurn({});
    setRevealedTranslations(new Set());
    setEditingTurnId(null);
    setEditText("");
    setEditError("");
  }

  function openSession(id: string) {
    resetSessionUiState();
    setActiveId(id);
  }

  function backToList() {
    resetSessionUiState();
    setActiveId(null);
  }

  async function startConversation() {
    if (!connection) {
      setStartError(t("talk-need-llm"));
      return;
    }
    const conn = connectionForTask("conversation");
    if (!conn) return;
    setStartError("");
    setStarting(true);
    try {
      const params = {
        connection: conn,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        recentTitles: sessions.slice(0, 10).map((s) => s.title),
        topicRequest: topicRequest.trim() || undefined,
      };
      const missionStart = mode === "inquiry" ? await requestInquiryStart(params)
        : mode === "answer" ? await requestAnswerStart(params) : undefined;
      const result = missionStart ?? await requestConversationStart(params);
      const opening = newTurn({
        role: "assistant",
        text: result.opening,
        reading: result.openingReading,
        translation: result.openingTranslation,
      });
      const session = addConversation({
        language: settings.activeLanguage,
        title: result.title,
        scenario: result.scenario,
        mode,
        mission: missionStart?.mission,
        facts: missionStart?.facts,
        turns: [opening],
      });
      openSession(session.id);
    } catch (e) {
      setStartError(localizeNetworkError(e, t("talk-start-failed")));
    } finally {
      setStarting(false);
    }
  }

  /** Builds the learner+assistant turn pair in all modes, feeds
   * lib/level.ts's proficiency estimate, and fires the
   * background mistake-card auto-extraction — shared by sendMessage
   * (appends to the log) and submitEdit (replaces the last exchange). */
  function buildReplyTurns(
    result: ConversationReplyResult & Partial<InquiryReplyResult & AnswerReplyResult>,
    learnerText: string,
  ): [ConversationTurn, ConversationTurn] {
    const learnerTurn = newTurn({
      role: "learner",
      text: learnerText,
      corrected: result.corrected,
      correctedReading: result.correctedReading,
      correctedTranslation: result.correctedTranslation,
      reasons: result.reasons,
      suggestion: result.suggestion,
      suggestionReading: result.suggestionReading,
      suggestionTranslation: result.suggestionTranslation,
      suggestionReason: result.suggestionReason,
      understanding: result.understanding,
      unclearReason: result.unclearReason,
      answerQuality: result.answerQuality,
      conveyedFactIds: result.conveyedFactIds,
    });
    const assistantTurn = newTurn({
      role: "assistant",
      text: result.reply,
      reading: result.replyReading,
      translation: result.replyTranslation,
      revealedFactIds: result.revealedFactIds,
    });

    // Feed the per-language proficiency estimate (lib/level.ts) — a
    // flawless turn (corrected === "") is a positive signal too.
    recordOutputSample(sessionLanguage, learnerText, result.corrected);

    // Fire-and-forget background mistake-card extraction (lib/autoExtract.ts):
    // never awaited, so it can't block the chat flow or the typing
    // indicator. Gates on settings.autoExtractCards itself; the resolved
    // notice is attached to this learner turn's correction block.
    const cardsConn = connectionForTask("cards");
    if (result.corrected.trim() && cardsConn) {
      autoExtractMistakeCards({
        connection: cardsConn,
        targetLanguage: sessionLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: learnerText,
        corrected: result.corrected,
        reasons: result.reasons,
        sourceTopicId: null,
      }).then((added) => {
        if (added.length > 0) setAutoAddedByTurn((prev) => ({ ...prev, [learnerTurn.id]: added }));
      });
    }

    return [learnerTurn, assistantTurn];
  }

  async function saveExchange(session: ConversationSession, turns: ConversationTurn[], learnerText: string, conn: LlmConnection) {
    const params = {
      connection: conn,
      targetLanguage: sessionLanguage,
      nativeLanguage: settings.nativeLanguage,
      scenario: session.scenario,
      turns,
      learnerText,
    };
    const result = session.mode === "inquiry"
      ? await requestInquiryReply({ ...params, mission: session.mission, facts: session.facts, revealedFactIds: revealedFactIds({ turns }) })
      : session.mode === "answer"
        ? await requestAnswerReply({ ...params, mission: session.mission, facts: session.facts })
        : await requestConversationReply(params);
    if (session.mode !== "free" && !loadConversations().some((latest) => latest.id === session.id && latest.updatedAt === session.updatedAt)) {
      throw new Error(t("talk-send-failed"));
    }
    const nextTurns = [...turns, ...buildReplyTurns(result, learnerText)];
    const finished = session.mode === "answer" && shouldFinishAnswerPractice({ facts: session.facts, turns: nextTurns });
    updateConversation(session.id, {
      turns: nextTurns,
      ...(finished ? { endedAt: new Date().toISOString() } : {}),
    });
  }

  async function sendMessage(event: Event) {
    event.preventDefault();
    if (!activeSession || activeSession.endedAt || sending || editSubmitting || !text.trim()) return;
    if (!connection) {
      setSendError(t("talk-need-llm"));
      return;
    }
    const conn = connectionForTask("conversation");
    if (!conn) return;
    setSendError("");
    setSending(true);
    const learnerText = text;
    try {
      await saveExchange(activeSession, activeSession.turns, learnerText, conn);
      setText("");
    } catch (e) {
      setSendError(localizeNetworkError(e, t("talk-send-failed")));
    } finally {
      setSending(false);
    }
  }

  function startEdit(turn: ConversationTurn) {
    setEditingTurnId(turn.id);
    setEditText(turn.text);
    setEditError("");
  }

  function cancelEdit() {
    setEditingTurnId(null);
    setEditText("");
    setEditError("");
  }

  /** Replaces the last learner+assistant exchange in place: drops that pair
   * from the log, then requests a reply against the history
   * before it with the retyped text, same as a fresh sendMessage but
   * overwriting instead of appending. Only ever offered for the most recent
   * exchange (see editableTurnId) so earlier turns can't drift out of sync
   * with what the AI partner said next. */
  async function submitEdit(event: Event) {
    event.preventDefault();
    if (!activeSession || activeSession.endedAt || editSubmitting || editingTurnId === null || !editText.trim()) return;
    const editIndex = activeSession.turns.findIndex((turn) => turn.id === editingTurnId);
    if (editIndex === -1) return;
    const historyTurns = activeSession.turns.slice(0, editIndex);
    if (!connection) {
      setEditError(t("talk-need-llm"));
      return;
    }
    const conn = connectionForTask("conversation");
    if (!conn) return;
    setEditError("");
    setEditSubmitting(true);
    const learnerText = editText;
    try {
      await saveExchange(activeSession, historyTurns, learnerText, conn);
      cancelEdit();
    } catch (e) {
      setEditError(localizeNetworkError(e, t("talk-send-failed")));
    } finally {
      setEditSubmitting(false);
    }
  }

  /** Manually save the changed sentence(s) in one learner turn's correction
   * as SRS cards (lib/sentenceCards.ts) — distinct from the background
   * auto-extraction above: learner-triggered, per-turn, and always offered
   * regardless of settings.autoExtractCards. */
  async function saveTurnSentenceCards(turn: ConversationTurn) {
    if (!cardsConnection || !turn.corrected) return;
    const conn = connectionForTask("cards");
    if (!conn) return;
    setSentenceCardsByTurn((prev) => ({ ...prev, [turn.id]: { kind: "saving" } }));
    try {
      const added = await saveSentenceCards({
        connection: conn,
        targetLanguage: sessionLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: turn.text,
        corrected: turn.corrected,
        sourceTopicId: null,
      });
      setSentenceCardsByTurn((prev) => ({ ...prev, [turn.id]: { kind: "saved", count: added.length } }));
    } catch (e) {
      setSentenceCardsByTurn((prev) => ({
        ...prev,
        [turn.id]: { kind: "error", message: localizeNetworkError(e, t("talk-save-sentence-failed")) },
      }));
    }
  }

  function endSession() {
    if (!activeSession) return;
    updateConversation(activeSession.id, { endedAt: new Date().toISOString() });
  }

  function retryMission(session: ConversationSession) {
    const opening = session.turns.find((turn) => turn.role === "assistant");
    const retry = addConversation({
      language: session.language,
      title: session.title,
      scenario: session.scenario,
      mode: session.mode,
      mission: session.mission,
      facts: session.facts,
      retryOfId: session.id,
      turns: opening ? [newTurn({ role: "assistant", text: opening.text, reading: opening.reading, translation: opening.translation })] : [],
    });
    openSession(retry.id);
  }

  const correctedTurns = activeSession ? activeSession.turns.filter((turn) => turn.role === "learner" && turn.corrected) : [];

  // The one learner turn (if any) eligible for "edit + resend": the last
  // exchange in an active (not-ended) session. Editing an earlier turn would
  // desync it from what the AI partner already said in reply, so it's never
  // offered.
  const lastTwoTurns = activeSession ? activeSession.turns.slice(-2) : [];
  const editableTurnId =
    activeSession && !activeSession.endedAt && lastTwoTurns.length === 2 && lastTwoTurns[0].role === "learner" && lastTwoTurns[1].role === "assistant"
      ? lastTwoTurns[0].id
      : null;

  async function extractCards() {
    if (!activeSession || !cardsConnection || correctedTurns.length === 0) return;
    const conn = connectionForTask("cards");
    if (!conn) return;
    setExtractError("");
    setExtracting(true);
    try {
      const found = await requestMistakeCards({
        connection: conn,
        targetLanguage: sessionLanguage,
        nativeLanguage: settings.nativeLanguage,
        original: correctedTurns.map((turn) => turn.text).join("\n"),
        corrected: correctedTurns.map((turn) => turn.corrected).join("\n"),
        reasons: correctedTurns.map((turn) => turn.reasons).filter(Boolean).join("\n"),
      });
      setCandidates(found);
    } catch (e) {
      setExtractError(localizeNetworkError(e, t("talk-extract-failed")));
    } finally {
      setExtracting(false);
    }
  }

  function addSelectedCards(selected: CardCandidate[]) {
    if (!activeSession) return;
    const targetLanguage = activeSession.language;
    const added = selected.map((c) => addCard({ ...c, source: "mistake", sourceTopicId: null, language: targetLanguage }));
    void scoreSavedCards(added, { targetLanguage, nativeLanguage: settings.nativeLanguage });
    setCardsAdded(selected.length);
    setCandidates(null);
  }

  if (!activeSession) {
    return (
      <div class="view-container talk-view">
        <section class="card-panel">
          <h2>{t("talk-start-heading")}</h2>
          <div class="talk-mode-toggle" role="group" aria-label={t("talk-mode-label")}>
            <button type="button" aria-pressed={mode === "free"} onClick={() => setMode("free")} disabled={starting}>
              {t("talk-mode-free")}
            </button>
            <button type="button" aria-pressed={mode === "inquiry"} onClick={() => setMode("inquiry")} disabled={starting}>
              {t("talk-mode-inquiry")}
            </button>
            <button type="button" aria-pressed={mode === "answer"} onClick={() => setMode("answer")} disabled={starting}>
              {t("talk-mode-answer")}
            </button>
          </div>
          <p class="hint-text">{t(mode === "inquiry" ? "talk-inquiry-start-hint" : mode === "answer" ? "talk-answer-start-hint" : "talk-start-hint")}</p>
          <div class="field-grid">
            <label>
              {t("talk-topic-request-label")}
              <input
                type="text"
                value={topicRequest}
                onInput={(e) => setTopicRequest((e.target as HTMLInputElement).value)}
                placeholder={t("talk-topic-request-placeholder")}
              />
            </label>
          </div>
          <div class="button-row">
            <button type="button" class="primary-button" onClick={startConversation} disabled={starting}>
              <MessageCircle size={16} />
              {starting ? t("talk-starting") : t("talk-start-button")}
            </button>
            {levelBand && <span class="language-badge talk-level-badge">{t("talk-level-badge", { band: levelBand })}</span>}
          </div>
          {!connection && <p class="hint-text status-warn">{t("talk-need-llm")}</p>}
          {connection && <p class="hint-text">{t("talk-level-hint")}</p>}
          {startError && <p class="error-text">{startError}</p>}
        </section>

        {sessions.length > 0 && (
          <section class="card-panel">
            <h2>{t("talk-past-sessions-heading")}</h2>
            <ul class="talk-session-list">
              {sessions.map((s) => (
                <li key={s.id} class="talk-session-item">
                  <button type="button" class="talk-session-open" onClick={() => openSession(s.id)}>
                    <span class="talk-session-title">{s.title}</span>
                    <span class="talk-session-meta">
                      <span>{new Date(s.createdAt).toLocaleDateString()}</span>
                      <span>{t("talk-turn-count", { count: s.turns.length })}</span>
                      {s.mode === "inquiry" && <span class="talk-inquiry-badge">{t("talk-mode-inquiry")}</span>}
                      {s.mode === "answer" && <span class="talk-inquiry-badge">{t("talk-mode-answer")}</span>}
                      {s.endedAt && <span class="talk-ended-badge">{t("talk-ended-badge")}</span>}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="icon-button talk-session-delete"
                    onClick={() => deleteConversation(s.id)}
                    aria-label={t("talk-delete-session")}
                    title={t("talk-delete-session")}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }

  const inquiry = activeSession.mode === "inquiry";
  const answer = activeSession.mode === "answer";
  const splitLayout = inquiry || answer || !!activeSession.scenario;
  return (
    <div class={`view-container talk-view${splitLayout ? " talk-view--split" : ""}`}>
      <section class="card-panel talk-panel">
        <aside class="talk-details">
          <div class="topic-header">
            <h2>{activeSession.title}</h2>
            {activeSession.endedAt && <span class="talk-ended-badge">{t("talk-ended-badge")}</span>}
          </div>
          {activeSession.scenario && <p class="talk-scenario">{activeSession.scenario}</p>}
          {inquiry && (activeSession.endedAt ? (
            <InquiryDebrief
              session={activeSession}
              previous={sessions.find((session) => session.id === activeSession.retryOfId)}
              language={sessionLanguage}
              speech={speech}
              onRetry={() => retryMission(activeSession)}
            />
          ) : <InquiryPanel session={activeSession} language={sessionLanguage} speech={speech} />)}
          {answer && (activeSession.endedAt ? (
            <AnswerPracticeDebrief
              key={activeSession.id}
              session={activeSession}
              previous={sessions.find((session) => session.id === activeSession.retryOfId)}
              language={sessionLanguage}
              nativeLanguage={settings.nativeLanguage}
              connectionAvailable={!!connection}
              onRetry={() => retryMission(activeSession)}
            />
          ) : <AnswerPracticePanel key={activeSession.id} session={activeSession} />)}
        </aside>

        <div class="talk-conversation">
          <div class="talk-log">
            {activeSession.turns.map((turn) => (
              <TalkBubble
                key={turn.id}
                turn={turn}
                inquiry={inquiry}
                answer={answer}
                language={sessionLanguage}
                speech={speech}
                autoAdded={autoAddedByTurn[turn.id]}
                sentenceCardsState={sentenceCardsByTurn[turn.id]}
                onSaveSentenceCards={() => saveTurnSentenceCards(turn)}
                canSaveSentenceCards={!!cardsConnection}
                showReadingAids={settings.showReadingAids}
                translationRevealed={revealedTranslations.has(turn.id)}
                onToggleTranslation={() => toggleTranslation(turn.id)}
                canEdit={turn.id === editableTurnId && !sending && !editSubmitting}
                editing={editingTurnId === turn.id}
                editText={editText}
                onEditTextChange={setEditText}
                onStartEdit={() => startEdit(turn)}
                onCancelEdit={cancelEdit}
                onSubmitEdit={submitEdit}
                editSubmitting={editSubmitting}
                editError={editError}
              />
            ))}
            {sending && <p class="talk-typing-indicator">{t("talk-typing")}</p>}
          </div>
          {speech.speechError && <p class="speak-error">{speech.speechError}</p>}

          {!activeSession.endedAt && editingTurnId === null && (
            <form class="talk-composer" onSubmit={sendMessage}>
              <textarea
                ref={composerRef}
                class="practice-textarea"
                value={text}
                onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !sending && text.trim()) {
                    e.preventDefault();
                    sendMessage(e);
                  }
                }}
                rows={3}
                placeholder={t("talk-composer-placeholder", { language: languageDisplayName(sessionLanguage) })}
              />
              <div class="button-row">
                <button type="submit" class="primary-button" disabled={sending || editSubmitting || !text.trim()}>
                  <Send size={16} />
                  {sending || editSubmitting ? (
                    t("talk-sending")
                  ) : (
                    <>
                      {t("talk-send")} <kbd class="kbd">Ctrl</kbd>+<kbd class="kbd">Enter</kbd>
                    </>
                  )}
                </button>
                <button type="button" onClick={endSession} disabled={(inquiry || answer) && sending}>
                  {t("talk-end-session")}
                </button>
              </div>
              {sendError && <p class="error-text">{sendError}</p>}
            </form>
          )}

          {activeSession.endedAt && correctedTurns.length > 0 && !settings.autoExtractCards && (
            <div class="talk-extract">
              {candidates === null ? (
                <div class="button-row">
                  <button type="button" onClick={extractCards} disabled={extracting || !cardsConnection}>
                    {extracting ? t("talk-extracting") : t("talk-extract-cards")}
                  </button>
                </div>
              ) : candidates.length > 0 ? (
                <MistakeCardPicker candidates={candidates} onAdd={addSelectedCards} onClose={() => setCandidates(null)} />
              ) : (
                <p class="hint-text">{t("talk-no-cards-found")}</p>
              )}
              {cardsAdded > 0 && <p class="hint-text status-ok">{t("talk-cards-added", { count: cardsAdded })}</p>}
              {extractError && <p class="error-text">{extractError}</p>}
            </div>
          )}

          <div class="button-row">
            <button type="button" onClick={backToList} disabled={(inquiry || answer) && (sending || editSubmitting)}>
              {t("talk-back-to-list")}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
