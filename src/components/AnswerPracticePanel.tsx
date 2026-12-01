import { useEffect, useRef, useState } from "preact/hooks";
import { Check, Circle, RotateCcw } from "lucide-preact";
import type { ConversationSession } from "../types";
import { answerPracticeQuestions, requestAnswerDebrief, summarizeAnswerPractice } from "../lib/answerPractice";
import { loadConversations, updateConversation } from "../lib/conversation";
import { connectionForTask } from "../lib/llmConnection";
import { localizeNetworkError } from "../lib/network";
import { t } from "../i18n";

function RoleCard({ session, debrief = false }: { session: ConversationSession; debrief?: boolean }) {
  const { conveyed } = summarizeAnswerPractice(session);
  const conveyedIds = new Set(conveyed.map((fact) => fact.id));
  return (
    <ul class="talk-inquiry-list">
      {session.facts.map((fact) => {
        const done = conveyedIds.has(fact.id);
        const status = t(done ? "talk-answer-conveyed" : "talk-answer-not-conveyed");
        return (
          <li key={fact.id} class="talk-inquiry-check">
            {done ? <Check size={16} class="talk-inquiry-check-mark" aria-label={status} /> : <Circle size={16} aria-label={status} />}
            <div>
              <p>{fact.label}</p>
              <p class="talk-inquiry-answer">{fact.detail}</p>
              {debrief && <span class={`talk-inquiry-badge ${done ? "talk-answer-quality-full" : "talk-answer-quality-none"}`}>{status}</span>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function AnswerPracticePanel({ session }: { session: ConversationSession }) {
  const { conveyed, total } = summarizeAnswerPractice(session);
  return (
    <section class="talk-inquiry-panel">
      <div class="talk-inquiry-header">
        <h3>{t("talk-inquiry-mission")}</h3>
        <p class="talk-inquiry-badge" role="status">{t("talk-answer-progress", { count: conveyed.length, total })}</p>
      </div>
      <p>{session.mission}</p>
      <details class="talk-answer-role-card" open>
        <summary>{t("talk-answer-role-card")}</summary>
        <p class="hint-text">{t("talk-answer-role-hint")}</p>
        <RoleCard session={session} />
      </details>
    </section>
  );
}

export function AnswerPracticeDebrief({ session, previous, language, nativeLanguage, connectionAvailable, onRetry }: {
  session: ConversationSession;
  previous?: ConversationSession;
  language: string;
  nativeLanguage: string;
  connectionAvailable: boolean;
  onRetry: () => void;
}) {
  const { total, conveyed } = summarizeAnswerPractice(session);
  const previousSummary = previous ? summarizeAnswerPractice(previous) : undefined;
  const questions = answerPracticeQuestions(session);
  const answers = new Map((session.modelAnswers ?? []).map((answer) => [answer.questionTurnId, answer]));
  const missing = questions.some((question) => !answers.has(question.id));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), [session.id]);

  // Generate automatically at manual or automatic completion; persisted model
  // answers avoid another call when the learner revisits the ended session.
  // A concurrent edit, deletion or sync revision must not be overwritten.
  useEffect(() => {
    setError("");
    if (!missing || !connectionAvailable) {
      setLoading(false);
      return;
    }
    const connection = connectionForTask("conversation");
    if (!connection) return;
    let cancelled = false;
    setLoading(true);
    requestAnswerDebrief({ connection, targetLanguage: language, nativeLanguage, session }).then((modelAnswers) => {
      if (cancelled) return;
      if (loadConversations().some((latest) => latest.id === session.id && latest.updatedAt === session.updatedAt)) {
        updateConversation(session.id, { modelAnswers });
      } else {
        setError(t("talk-answer-debrief-failed"));
      }
    }).catch((e) => {
      if (!cancelled) setError(localizeNetworkError(e, t("talk-answer-debrief-failed")));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [session.id, session.updatedAt, missing, connectionAvailable, language, nativeLanguage, attempt]);

  return (
    <section class="talk-inquiry-panel">
      <h3 ref={headingRef} tabIndex={-1}>{t("talk-inquiry-debrief")}</h3>
      <p class="talk-inquiry-badge">{t("talk-answer-progress", { count: conveyed.length, total })}</p>
      {previousSummary && <p class="hint-text">{t("talk-answer-previous", { count: previousSummary.conveyed.length, total: previousSummary.total })}</p>}
      <h4>{t("talk-answer-role-card")}</h4>
      <RoleCard session={session} debrief />
      {questions.length > 0 && (
        <>
          <h4>{t("talk-answer-model-answers")}</h4>
          {missing && loading && <p class="hint-text" role="status">{t("talk-answer-debrief-loading")}</p>}
          {missing && !connectionAvailable && <p class="hint-text status-warn">{t("talk-need-llm")}</p>}
          {error && <p class="error-text">{error}</p>}
          {missing && !loading && connectionAvailable && (
            <div class="button-row">
              <button type="button" onClick={() => setAttempt((n) => n + 1)}>{t("talk-answer-debrief-generate")}</button>
            </div>
          )}
          <ul class="talk-inquiry-list talk-inquiry-review">
            {questions.map((question) => {
              const index = session.turns.findIndex((turn) => turn.id === question.id);
              const reply = session.turns[index + 1];
              const model = answers.get(question.id);
              return (
                <li key={question.id}>
                  <dl>
                    <dt>{t("talk-answer-question")}</dt><dd>{question.text}</dd>
                    <dt>{t("talk-answer-your-answer")}</dt><dd>{reply?.role === "learner" ? reply.text : t("talk-answer-unanswered")}</dd>
                    {model && <>
                      <dt>{t("talk-answer-model-answer")}</dt><dd>{model.answer}</dd>
                      <dd class="hint-text">{model.translation}</dd>
                    </>}
                  </dl>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <div class="button-row">
        <button type="button" onClick={onRetry}>
          <RotateCcw size={16} aria-hidden="true" />
          {t("talk-inquiry-retry")}
        </button>
      </div>
    </section>
  );
}
