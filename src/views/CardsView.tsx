import { useEffect, useRef, useState } from "preact/hooks";
import { ChevronDown, ChevronUp, Loader2, Pencil, Square, Trash2, Volume2 } from "lucide-preact";
import {
  addCard, deleteCard, loadCards, mergeCards, PRIORITY_HIGH, PRIORITY_LOW, PRIORITY_NORMAL,
  priorityLevel, setCardPriority, setCardSuspended, subscribeCards, updateCard,
} from "../lib/cards";
import { loadSettings, subscribeSettings } from "../lib/settings";
import { loadTopics, subscribeTopics } from "../lib/topics";
import { languageDisplayName, readingSpec } from "../lib/languages";
import { CardFront } from "../components/CardFront";
import { LanguageSelect } from "../components/LanguageSelect";
import { MistakeCardPicker } from "../components/MistakeCardPicker";
import { getUiLanguage, t } from "../i18n";
import { useSpeech } from "../hooks/useSpeech";
import { useLlmConnection } from "../hooks/useLlmConnection";
import { connectionForTask, decisionTargetForApp } from "../lib/llmConnection";
import { scoreSavedCards } from "../lib/decision";
import { localizeNetworkError } from "../lib/network";
import { requestCardMerges, requestTranslationCards } from "../lib/llm";
import type { CardCandidate, CardMergeGroup } from "../lib/parse";
import { CardMergePanel } from "../components/CardMergePanel";
import {
  dismiss,
  loadInboxItems,
  markImported,
  resolvePayload,
  subscribeInbox,
} from "../lib/cardInbox";
import type { LingoCardInboxItem, LingoCardPayloadV1 } from "../lib/cardInbox";
import { deterministicCandidates } from "../lib/inboxCandidates";
import type { LlmConnection } from "../lib/llmConnection";
import type { Card } from "../types";

const CARD_PRIORITIES = { low: PRIORITY_LOW, normal: PRIORITY_NORMAL, high: PRIORITY_HIGH } as const;

/** Days until due relative to local midnight; null for an unparsable date. */
function dueDiffDays(dueAt: string): number | null {
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - today.getTime()) / 86_400_000);
}

function formatDue(diffDays: number | null): string {
  if (diffDays === null) return "";
  if (diffDays <= 0) return t("cards-due-ready");
  if (diffDays === 1) return t("cards-due-tomorrow");
  return t("cards-due-days", { days: diffDays });
}

/** Fetch state for one inbox row's payload — driven by lib/cardInbox.ts's
 * resolvePayload, kept local to the row instead of lifted to CardsView since
 * only one item is ever expanded/resolving at a time in practice, and
 * per-row state keeps each row's async fetch independent of the others. */
type RowResolution = { kind: "idle" } | { kind: "loading" } | { kind: "ok"; payload: LingoCardPayloadV1 } | { kind: "transient" } | { kind: "permanent" };

/** One `lingo-card-inbox` row: collapsed shows just the sender's lightweight
 * preview (no CID fetch yet); expanding triggers `resolvePayload` and, once
 * resolved, shows the deterministic candidates (see lib/inboxCandidates.ts)
 * through the shared MistakeCardPicker, plus an optional AI-assisted
 * extraction pass that appends more candidates to the same picker. */
function InboxItemRow({
  item,
  cards,
  connection,
  nativeLanguage,
}: {
  item: LingoCardInboxItem;
  cards: Card[];
  connection: LlmConnection | null;
  nativeLanguage: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [resolution, setResolution] = useState<RowResolution>({ kind: "idle" });
  const [candidates, setCandidates] = useState<CardCandidate[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState("");

  async function resolve() {
    setResolution({ kind: "loading" });
    setError("");
    const result = await resolvePayload(item);
    if (result.kind === "resolved") {
      setCandidates(deterministicCandidates(item, result.payload));
      setResolution({ kind: "ok", payload: result.payload });
    } else {
      // "permanent" already recorded dismiss(item.id) inside resolvePayload;
      // this row disappears on the next inbox refresh (subscribeInbox fires
      // off that same storage write) before the "invalid" message below
      // matters much, but it's accurate for the brief moment it's visible.
      setResolution({ kind: result.kind });
    }
  }

  function toggleExpand() {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (resolution.kind === "idle") resolve();
  }

  async function extractWithAi() {
    if (!connection || resolution.kind !== "ok") return;
    const conn = connectionForTask("cards");
    if (!conn) return;
    setExtracting(true);
    setError("");
    try {
      const payload = resolution.payload;
      const natural = payload.translations.find((tr) => tr.tone === "Natural") ?? payload.translations[0];
      const found = await requestTranslationCards({
        connection: conn,
        targetLanguage: item.targetLanguage,
        nativeLanguage,
        sourceText: payload.sourceText,
        translationText: natural?.text ?? "",
      });
      setCandidates((prev) => [...prev, ...found]);
    } catch (e) {
      setError(localizeNetworkError(e, t("cards-inbox-extract-failed")));
    } finally {
      setExtracting(false);
    }
  }

  function addSelected(selected: CardCandidate[]) {
    const added = selected.map((c) => addCard({ ...c, source: "translate", sourceTopicId: null, language: item.targetLanguage }));
    void scoreSavedCards(added, { targetLanguage: item.targetLanguage, nativeLanguage });
    markImported(item.id);
  }

  const duplicateFlags = candidates.map((c) => cards.some((existing) => existing.front === c.front && existing.language === item.targetLanguage));

  return (
    <li class="card-list-entry">
      <div class="card-list-item card-list-clickable" onClick={toggleExpand}>
        <div class="card-list-main">
          <strong>{item.sourcePreview}</strong>
        </div>
        <div class="card-list-meta">
          <span class="source-badge">{t(item.kind === "explain" ? "cards-inbox-kind-explain" : "cards-inbox-kind-translate")}</span>
          <span class="language-badge">{languageDisplayName(item.targetLanguage)}</span>
          <button
            type="button"
            class="icon-button"
            onClick={(e) => {
              e.stopPropagation();
              toggleExpand();
            }}
            title={expanded ? t("cards-collapse-title") : t("cards-expand-title")}
            aria-label={expanded ? t("cards-collapse-title") : t("cards-expand-title")}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <button
            type="button"
            class="icon-button"
            onClick={(e) => {
              e.stopPropagation();
              dismiss(item.id);
            }}
            title={t("cards-inbox-dismiss-title")}
            aria-label={t("cards-inbox-dismiss-title")}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {expanded && (
        <div class="card-list-detail">
          {resolution.kind === "loading" && <p class="hint-text">{t("cards-inbox-loading")}</p>}
          {resolution.kind === "transient" && (
            <p class="error-text">
              {t("cards-inbox-fetch-failed")}{" "}
              <button type="button" class="link-button" onClick={resolve}>
                {t("cards-inbox-retry")}
              </button>
            </p>
          )}
          {resolution.kind === "permanent" && <p class="error-text">{t("cards-inbox-invalid")}</p>}
          {resolution.kind === "ok" && (
            <>
              {error && <p class="error-text">{error}</p>}
              {candidates.length === 0 ? (
                <p class="hint-text">{t("cards-inbox-no-candidates")}</p>
              ) : (
                <MistakeCardPicker
                  candidates={candidates}
                  duplicateFlags={duplicateFlags}
                  ariaLabel={t("cards-inbox-picker-aria-label")}
                  addLabel={t("cards-inbox-add-selected")}
                  cancelLabel={t("cards-inbox-picker-cancel")}
                  duplicateLabel={t("cards-inbox-already-added")}
                  onAdd={addSelected}
                  onClose={() => setExpanded(false)}
                />
              )}
              {connection && (
                <button type="button" onClick={extractWithAi} disabled={extracting}>
                  {extracting ? t("cards-inbox-extracting") : t("cards-inbox-extract-ai")}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
}

export function CardsView() {
  const [cards, setCards] = useState<Card[]>(loadCards);
  useEffect(() => subscribeCards(() => setCards(loadCards())), []);

  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);

  const { connection } = useLlmConnection("cards");
  const decisionTarget = decisionTargetForApp();
  const importanceAbort = useRef<AbortController | null>(null);
  const [importanceProgress, setImportanceProgress] = useState<{
    completed: number; total: number; status: "running" | "done" | "cancelled";
  } | null>(null);
  useEffect(() => {
    setImportanceProgress(null);
    return () => {
      importanceAbort.current?.abort();
      importanceAbort.current = null;
    };
  }, [settings.activeLanguage, decisionTarget?.baseUrl, decisionTarget?.model, decisionTarget?.apiKey]);

  // "類似カードを整理" — LLM-assisted merge cleanup (lib/llm.ts
  // requestCardMerges / lib/cards.ts mergeCards). Scoped to the current
  // active language, so a language switch invalidates any pending
  // suggestions (their card ids no longer match what's shown).
  const [mergeGroups, setMergeGroups] = useState<CardMergeGroup[]>([]);
  const [mergeScanning, setMergeScanning] = useState(false);
  const [mergeError, setMergeError] = useState("");
  const [mergeNoneFound, setMergeNoneFound] = useState(false);
  const [mergeMessage, setMergeMessage] = useState("");
  useEffect(() => {
    setMergeGroups([]);
    setMergeError("");
    setMergeNoneFound(false);
    setMergeMessage("");
  }, [settings.activeLanguage]);

  const [inboxItems, setInboxItems] = useState<LingoCardInboxItem[]>(loadInboxItems);
  useEffect(() => subscribeInbox(() => setInboxItems(loadInboxItems())), []);
  const [showInbox, setShowInbox] = useState(false);

  const speech = useSpeech();

  const [showForm, setShowForm] = useState(false);
  const [suspendedOnly, setSuspendedOnly] = useState(false);
  const [front, setFront] = useState("");
  const [reading, setReading] = useState("");
  const [meaning, setMeaning] = useState("");
  const [exampleSentence, setExampleSentence] = useState("");
  const [context, setContext] = useState("");
  const [cloze, setCloze] = useState("");
  const [language, setLanguage] = useState(settings.activeLanguage);
  // Refocused after a successful add so keyboard-only users can keep
  // entering cards without reaching for the mouse.
  const frontInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setLanguage(settings.activeLanguage);
  }, [settings.activeLanguage]);

  const [topics, setTopics] = useState(() => loadTopics());
  useEffect(() => subscribeTopics(() => setTopics(loadTopics())), []);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Which cards' example-sentence translation is currently revealed — same
  // idea as PracticeView's promptTranslationRevealed, just keyed per-card
  // since this list shows many cards at once.
  const [exampleTranslationRevealedIds, setExampleTranslationRevealedIds] = useState<Set<string>>(new Set());
  function toggleExampleTranslation(id: string) {
    setExampleTranslationRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const [editingId, setEditingId] = useState<string | null>(null);
  // Set when a save could not be persisted; the form then stays open with the
  // learner's edits and shows the failure in place of the Ctrl+Enter hint.
  const [editSaveFailed, setEditSaveFailed] = useState(false);
  const [editFront, setEditFront] = useState("");
  const [editReading, setEditReading] = useState("");
  const [editMeaning, setEditMeaning] = useState("");
  const [editExample, setEditExample] = useState("");
  const [editContext, setEditContext] = useState("");
  const [editCloze, setEditCloze] = useState("");

  function startEdit(c: Card) {
    setEditingId(c.id);
    setEditSaveFailed(false);
    setEditFront(c.front);
    setEditReading(c.reading);
    setEditMeaning(c.meaning);
    setEditExample(c.exampleSentence);
    setEditContext(c.context);
    setEditCloze(c.cloze);
  }

  function cancelEdit() {
    setEditingId(null);
  }

  function saveEdit(event: Event, id: string) {
    event.preventDefault();
    if (!canSubmitEdit()) return;
    const saved = updateCard(id, {
      front: editFront,
      reading: editReading,
      meaning: editMeaning,
      exampleSentence: editExample,
      context: editContext,
      cloze: editCloze,
    });
    // updateCard returns null when the write fails: keep the form open so the
    // learner can retry with Save without retyping anything.
    if (!saved) {
      setEditSaveFailed(true);
      return;
    }
    setEditSaveFailed(false);
    setEditingId(null);
  }

  function sourceTopicTitle(c: Card): string | null {
    if ((c.source !== "mistake" && c.source !== "sentence") || !c.sourceTopicId) return null;
    return topics.find((tp) => tp.id === c.sourceTopicId)?.title ?? null;
  }

  function canSubmitNew(): boolean {
    return front.trim() !== "" && meaning.trim() !== "";
  }

  function submit(event: Event) {
    event.preventDefault();
    if (!canSubmitNew()) return;
    const added = addCard({
      front,
      reading,
      meaning,
      exampleSentence,
      context,
      cloze,
      source: "manual",
      language: settings.targetLanguages.length > 1 ? language : settings.targetLanguages[0],
    });
    void scoreSavedCards([added], { targetLanguage: settings.activeLanguage, nativeLanguage: settings.nativeLanguage });
    setFront("");
    setReading("");
    setMeaning("");
    setExampleSentence("");
    setContext("");
    setCloze("");
    setLanguage(settings.activeLanguage);
    // Keep the form open and return focus to the first field so a
    // keyboard-only user can immediately enter the next card.
    frontInputRef.current?.focus();
  }

  // Ctrl+Enter / Cmd+Enter submits the new-card form from any of its fields.
  function handleNewCardKeyDown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canSubmitNew()) {
      e.preventDefault();
      submit(e);
    }
  }

  function canSubmitEdit(): boolean {
    return editFront.trim() !== "" && editMeaning.trim() !== "";
  }

  // Ctrl+Enter / Cmd+Enter saves the in-place edit form from any of its fields.
  function handleEditKeyDown(e: KeyboardEvent, id: string) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canSubmitEdit()) {
      e.preventDefault();
      saveEdit(e, id);
    }
  }

  const visible = cards.filter((c) => !c.language || c.language === settings.activeLanguage);
  const unscored = visible.filter((c) => c.prioritySource === "default");
  const sorted = visible.filter((c) => !suspendedOnly || c.suspended)
    .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());

  async function estimateImportance() {
    if (!decisionTarget || importanceAbort.current || unscored.length === 0) return;
    const controller = new AbortController();
    importanceAbort.current = controller;
    setImportanceProgress({ completed: 0, total: unscored.length, status: "running" });
    await scoreSavedCards(unscored, {
      targetLanguage: settings.activeLanguage,
      nativeLanguage: settings.nativeLanguage,
      signal: controller.signal,
      onProgress: (completed, total) => setImportanceProgress({ completed, total, status: "running" }),
    });
    if (importanceAbort.current !== controller) return;
    importanceAbort.current = null;
    setImportanceProgress((progress) => progress && { ...progress, status: "done" });
  }

  function cancelImportanceEstimate() {
    importanceAbort.current?.abort();
    importanceAbort.current = null;
    setImportanceProgress((progress) => progress && { ...progress, status: "cancelled" });
  }

  const cardLanguage = settings.targetLanguages.length > 1 ? language : settings.targetLanguages[0];
  const readingField = readingSpec(cardLanguage);

  const cardsById = new Map(cards.map((c) => [c.id, c]));

  async function scanForMerges() {
    const conn = connectionForTask("cards");
    if (!conn) return;
    setMergeScanning(true);
    setMergeError("");
    setMergeNoneFound(false);
    setMergeMessage("");
    try {
      const found = await requestCardMerges({
        connection: conn,
        targetLanguage: settings.activeLanguage,
        nativeLanguage: settings.nativeLanguage,
        cards: visible.map((c) => ({
          id: c.id,
          front: c.front,
          reading: c.reading,
          meaning: c.meaning,
          exampleSentence: c.exampleSentence,
          context: c.context,
          cloze: c.cloze,
        })),
      });
      setMergeGroups(found);
      setMergeNoneFound(found.length === 0);
    } catch (e) {
      setMergeError(localizeNetworkError(e, t("cards-merge-failed")));
    } finally {
      setMergeScanning(false);
    }
  }

  function handleMerge(accepted: CardMergeGroup[]) {
    for (const group of accepted) {
      mergeCards(group.cardIds, group.merged);
    }
    setMergeGroups([]);
    setMergeMessage(t("cards-merge-success", { count: accepted.length }));
  }

  return (
    <div class="view-container cards-view">
      <section class="card-panel">
        <div class="topic-header">
          <h2>{t("cards-heading", { count: sorted.length })}</h2>
          <button type="button" onClick={() => setShowForm((v) => !v)}>
            {showForm ? t("cards-close") : t("cards-add-button")}
          </button>
        </div>

        {showForm && (
          <form class="field-grid" onSubmit={submit}>
            <label>
              {t("cards-label-front")}
              <input
                ref={frontInputRef}
                type="text"
                value={front}
                onInput={(e) => setFront((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
              />
            </label>
            <label>
              {t("cards-reading-optional", { label: readingField.label })}
              <input
                type="text"
                value={reading}
                onInput={(e) => setReading((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
                placeholder={readingField.placeholder}
              />
            </label>
            <label>
              {t("cards-label-meaning")}
              <input
                type="text"
                value={meaning}
                onInput={(e) => setMeaning((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
              />
            </label>
            <label>
              {t("cards-label-example")}
              <input
                type="text"
                value={exampleSentence}
                onInput={(e) => setExampleSentence((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
              />
            </label>
            <label>
              {t("cards-label-context")}
              <input
                type="text"
                value={context}
                onInput={(e) => setContext((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
              />
            </label>
            <label>
              {t("cards-label-cloze")}
              <input
                type="text"
                value={cloze}
                onInput={(e) => setCloze((e.target as HTMLInputElement).value)}
                onKeyDown={handleNewCardKeyDown}
              />
            </label>
            {settings.targetLanguages.length > 1 && (
              <label>
                {t("cards-label-language")}
                <LanguageSelect value={language} onChange={setLanguage} ariaLabel={t("cards-language-aria-label")} />
              </label>
            )}
            <div class="button-row">
              <button type="submit" class="primary-button">
                {t("cards-submit")}
              </button>
              <span class="hint-text">
                <kbd class="kbd">Ctrl</kbd>+<kbd class="kbd">Enter</kbd>
              </span>
            </div>
          </form>
        )}
      </section>

      <section class="card-panel">
        <div class="topic-header">
          <h2>{t("cards-inbox-heading", { count: inboxItems.length })}</h2>
          <button type="button" onClick={() => setShowInbox((v) => !v)}>
            {showInbox ? t("cards-close") : t("cards-inbox-open")}
          </button>
        </div>

        {showInbox &&
          (inboxItems.length === 0 ? (
            <p class="hint-text">{t("cards-inbox-empty")}</p>
          ) : (
            <ul class="card-list">
              {inboxItems.map((item) => (
                <InboxItemRow key={item.id} item={item} cards={cards} connection={connection} nativeLanguage={settings.nativeLanguage} />
              ))}
            </ul>
          ))}
      </section>

      {connection && visible.length >= 2 && (
        <section class="card-panel">
          <div class="topic-header">
            <h2>{t("cards-merge-section-heading")}</h2>
            <button type="button" onClick={scanForMerges} disabled={mergeScanning}>
              {mergeScanning ? t("cards-merge-scanning") : t("cards-merge-button")}
            </button>
          </div>
          {mergeError && <p class="error-text">{mergeError}</p>}
          {mergeNoneFound && <p class="hint-text">{t("cards-merge-none-found")}</p>}
          {mergeMessage && <p class="hint-text status-ok">{mergeMessage}</p>}
          {mergeGroups.length > 0 && (
            <>
              <p class="hint-text">{t("cards-merge-heading", { count: mergeGroups.length })}</p>
              <CardMergePanel
                groups={mergeGroups}
                cardsById={cardsById}
                onMerge={handleMerge}
                onClose={() => setMergeGroups([])}
              />
            </>
          )}
        </section>
      )}

      <section class="card-panel">
        {decisionTarget && (
          <div class="button-row">
            <button type="button" onClick={estimateImportance}
              disabled={importanceProgress?.status === "running" || unscored.length === 0}>
              {t("cards-estimate-importance")}
            </button>
            {importanceProgress?.status === "running" && (
              <button type="button" onClick={cancelImportanceEstimate}>{t("cards-estimate-cancel")}</button>
            )}
            {importanceProgress && (
              <span class="hint-text" role="status">
                {t(importanceProgress.status === "cancelled" ? "cards-estimate-cancelled" : "cards-estimate-progress",
                  { completed: importanceProgress.completed, total: importanceProgress.total })}
              </span>
            )}
          </div>
        )}
        <label class="button-row">
          <input type="checkbox" checked={suspendedOnly} onChange={(e) => setSuspendedOnly(e.currentTarget.checked)} />
          {t("cards-suspended-only")}
        </label>
        {speech.speechError && <p class="speak-error">{speech.speechError}</p>}
        {sorted.length === 0 ? (
          <p class="hint-text">{t(suspendedOnly ? "cards-suspended-empty" : "cards-empty")}</p>
        ) : (
          <ul class="card-list">
            {sorted.map((c) => {
              const expanded = expandedIds.has(c.id);
              const isEditing = editingId === c.id;
              const topicTitle = sourceTopicTitle(c);
              const editReadingField = readingSpec(c.language || settings.activeLanguage);
              return (
                <li key={c.id} class={`card-list-entry${c.suspended ? " is-suspended" : ""}`}>
                  <div class="card-list-item card-list-clickable" onClick={() => toggleExpand(c.id)}>
                    <div class="card-list-main">
                      <CardFront
                        front={c.front}
                        reading={c.reading}
                        language={c.language || settings.activeLanguage}
                        readingClassName="card-list-reading"
                        bold
                      />
                      <span class="card-list-meaning"> — {c.meaning}</span>
                    </div>
                    <div class="card-list-meta">
                      {c.suspended ? (
                        <span class="due-badge">{t("cards-suspended")}</span>
                      ) : (
                        <span class={`due-badge${(dueDiffDays(c.dueAt) ?? 1) <= 0 ? " due-badge-ready" : ""}`}>
                          {formatDue(dueDiffDays(c.dueAt))}
                        </span>
                      )}
                      {c.source === "mistake" && <span class="source-badge">{t("cards-source-mistake")}</span>}
                      {c.source === "translate" && <span class="source-badge">{t("cards-source-translate")}</span>}
                      {c.source === "sentence" && <span class="source-badge">{t("cards-source-sentence")}</span>}
                      {!c.cloze && <span class="cloze-missing-badge">{t("cards-cloze-missing")}</span>}
                      {settings.targetLanguages.length > 1 && c.language && (
                        <span class="language-badge">{languageDisplayName(c.language)}</span>
                      )}
                      {speech.supported && (
                        <button
                          type="button"
                          class="speak-button"
                          onClick={(e) => {
                            e.stopPropagation();
                            speech.speak(c.front, c.language || settings.activeLanguage, `${c.id}:front`);
                          }}
                          disabled={speech.loadingId === `${c.id}:front`}
                          aria-pressed={speech.speakingId === `${c.id}:front`}
                          aria-label={
                            speech.speakingId === `${c.id}:front` ? t("cards-speak-front-stop") : t("cards-speak-front")
                          }
                          title={speech.speakingId === `${c.id}:front` ? t("cards-speak-front-stop") : t("cards-speak-front")}
                        >
                          {speech.loadingId === `${c.id}:front` ? (
                            <Loader2 size={14} class="speak-button-spin" />
                          ) : speech.speakingId === `${c.id}:front` ? (
                            <Square size={14} />
                          ) : (
                            <Volume2 size={14} />
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        class="icon-button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleExpand(c.id);
                        }}
                        title={expanded ? t("cards-collapse-title") : t("cards-expand-title")}
                        aria-label={expanded ? t("cards-collapse-title") : t("cards-expand-title")}
                        aria-expanded={expanded}
                      >
                        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      </button>
                      <button
                        type="button"
                        class="icon-button"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteCard(c.id);
                        }}
                        title={t("cards-delete-title")}
                        aria-label={t("cards-delete-title")}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  <div class="button-row card-review-controls">
                    <label class="button-row">
                      {t("cards-priority")}
                      <select
                        value={priorityLevel(c.priority)}
                        onChange={(e) => setCardPriority(c.id, CARD_PRIORITIES[e.currentTarget.value as keyof typeof CARD_PRIORITIES])}
                      >
                        <option value="low">{t("cards-priority-low")}</option>
                        <option value="normal">{t("cards-priority-normal")}</option>
                        <option value="high">{t("cards-priority-high")}</option>
                      </select>
                    </label>
                    <button type="button" onClick={() => setCardSuspended(c.id, !c.suspended)}>
                      {t(c.suspended ? "cards-resume" : "cards-suspend")}
                    </button>
                  </div>

                  {expanded &&
                    (isEditing ? (
                      <form class="field-grid card-list-detail" onSubmit={(e) => saveEdit(e, c.id)}>
                        <label>
                          {t("cards-label-front")}
                          <input
                            type="text"
                            value={editFront}
                            onInput={(e) => setEditFront((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                          />
                        </label>
                        <label>
                          {t("cards-reading-optional", { label: editReadingField.label })}
                          <input
                            type="text"
                            value={editReading}
                            onInput={(e) => setEditReading((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                            placeholder={editReadingField.placeholder}
                          />
                        </label>
                        <label>
                          {t("cards-label-meaning")}
                          <input
                            type="text"
                            value={editMeaning}
                            onInput={(e) => setEditMeaning((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                          />
                        </label>
                        <label>
                          {t("cards-label-example")}
                          <input
                            type="text"
                            value={editExample}
                            onInput={(e) => setEditExample((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                          />
                        </label>
                        <label>
                          {t("cards-label-context")}
                          <input
                            type="text"
                            value={editContext}
                            onInput={(e) => setEditContext((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                          />
                        </label>
                        <label>
                          {t("cards-label-cloze")}
                          <input
                            type="text"
                            value={editCloze}
                            onInput={(e) => setEditCloze((e.target as HTMLInputElement).value)}
                            onKeyDown={(e) => handleEditKeyDown(e, c.id)}
                          />
                        </label>
                        <div class="button-row">
                          <button type="submit" class="primary-button">
                            {t("cards-save-button")}
                          </button>
                          <button type="button" onClick={cancelEdit}>
                            {t("cards-cancel-button")}
                          </button>
                          {editSaveFailed ? (
                            <span class="error-text" role="alert">{t("cards-edit-save-failed")}</span>
                          ) : (
                            <span class="hint-text">
                              <kbd class="kbd">Ctrl</kbd>+<kbd class="kbd">Enter</kbd>
                            </span>
                          )}
                        </div>
                      </form>
                    ) : (
                      <div class="card-list-detail">
                        {c.exampleSentence && (
                          <div class="card-detail-row">
                            <span class="card-detail-label">{t("cards-detail-example")}</span>
                            {c.exampleSentence}
                            {speech.supported && (
                              <button
                                type="button"
                                class="speak-button"
                                onClick={() =>
                                  speech.speak(c.exampleSentence, c.language || settings.activeLanguage, `${c.id}:example`)
                                }
                                disabled={speech.loadingId === `${c.id}:example`}
                                aria-pressed={speech.speakingId === `${c.id}:example`}
                                aria-label={
                                  speech.speakingId === `${c.id}:example`
                                    ? t("cards-speak-example-stop")
                                    : t("cards-speak-example")
                                }
                                title={
                                  speech.speakingId === `${c.id}:example`
                                    ? t("cards-speak-example-stop")
                                    : t("cards-speak-example")
                                }
                              >
                                {speech.loadingId === `${c.id}:example` ? (
                                  <Loader2 size={14} class="speak-button-spin" />
                                ) : speech.speakingId === `${c.id}:example` ? (
                                  <Square size={14} />
                                ) : (
                                  <Volume2 size={14} />
                                )}
                              </button>
                            )}
                            {c.exampleSentenceTranslation && (
                              <button
                                type="button"
                                class="link-button example-translation-toggle"
                                aria-expanded={exampleTranslationRevealedIds.has(c.id)}
                                onClick={() => toggleExampleTranslation(c.id)}
                              >
                                {exampleTranslationRevealedIds.has(c.id)
                                  ? t("cards-example-translation-hide")
                                  : t("cards-example-translation-show")}
                              </button>
                            )}
                            {c.exampleSentenceTranslation && exampleTranslationRevealedIds.has(c.id) && (
                              <p class="example-translation">{c.exampleSentenceTranslation}</p>
                            )}
                          </div>
                        )}
                        {c.context && (
                          <p class="card-detail-row">
                            <span class="card-detail-label">{t("cards-detail-context")}</span>
                            {c.context}
                          </p>
                        )}
                        {c.cloze && (
                          <p class="card-detail-row">
                            <span class="card-detail-label">{t("cards-detail-cloze")}</span>
                            {c.cloze}
                          </p>
                        )}
                        {topicTitle && (
                          <p class="card-detail-row card-detail-source">
                            {t("cards-detail-source-topic", { title: topicTitle })}
                          </p>
                        )}
                        <div class="card-detail-stats">
                          <span>
                            {t("cards-detail-created", {
                              date: new Date(c.createdAt).toLocaleDateString(getUiLanguage()),
                            })}
                          </span>
                          <span>
                            {t("cards-detail-stats", {
                              reps: c.reps,
                              lapses: c.lapses,
                              interval: c.intervalDays,
                            })}
                          </span>
                        </div>
                        <button type="button" class="link-button" onClick={() => startEdit(c)}>
                          <Pencil size={14} /> {t("cards-edit-button")}
                        </button>
                      </div>
                    ))}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
