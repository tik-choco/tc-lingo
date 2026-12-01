import { MistaiError } from "@tik-choco/mistai";
import { t } from "../../src/i18n";
import { requestFeedback, requestRetryFeedback } from "../../src/lib/llm";
import { isLabel, LANGUAGES } from "./cases";
import type { IntentCase } from "./cases";
import type { EvalRecord } from "./metrics";
import { createRedactor } from "./options";
import type { EvalOptions } from "./options";

/** Uses the app's HTTP path all the way through its own prompts and parsing.
 * Only diagnostic capture and scheduling live here. */
async function evaluateCase(testCase: IntentCase, repeat: number, connection: EvalOptions["connection"], redact: (text: string) => string): Promise<EvalRecord> {
  const record: EvalRecord = {
    ...testCase, repeat, predicted: null, reasons: "", latencyMs: 0,
    parseError: null, requestError: null,
  };
  const start = performance.now();
  try {
    const params = {
      ...LANGUAGES, connection,
      kind: testCase.kind, scene: testCase.scene, intent: testCase.intent,
      topicPrompt: testCase.topicPrompt, sourceText: testCase.sourceText,
    };
    const feedback = testCase.call === "feedback"
      ? await requestFeedback({ ...params, userText: testCase.learnerText })
      : await requestRetryFeedback({ ...params, retryPrompt: testCase.retryPrompt, retryAnswer: testCase.learnerText });
    record.reasons = redact(feedback.reasons);
    if (isLabel(feedback.intentAchieved)) record.predicted = feedback.intentAchieved;
    else record.parseError = 'Missing, invalid or empty intentAchieved (app returned "").';
  } catch (error) {
    // Mistai HTTP errors can contain arbitrary upstream bodies (including
    // credentials), so keep only the structured code and numeric status.
    if (error instanceof MistaiError) {
      const status = error.details?.status;
      record.requestError = `${error.code}${typeof status === "number" ? ` (HTTP ${status})` : ""}`;
    } else if (error instanceof Error && (
      ["error-parse-json", "error-missing-correction", "error-empty-response"].some(key => error.message === t(key)) ||
      (error instanceof TypeError && error.message.includes("corrected"))
    )) {
      record.parseError = redact(error.message);
    } else {
      // E.g. an interrupted streaming body. Never dump an arbitrary exception.
      record.requestError = "Unexpected request failure (details withheld).";
    }
  } finally {
    record.latencyMs = Math.round(performance.now() - start);
  }
  return record;
}

export async function runCases(cases: readonly IntentCase[], options: EvalOptions): Promise<EvalRecord[]> {
  const jobs = cases.flatMap(testCase => Array.from({ length: options.repeats }, (_, index) => ({ testCase, repeat: index + 1 })));
  const records: EvalRecord[] = Array(jobs.length);
  const redact = createRedactor(options.connection);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(options.concurrency, jobs.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= jobs.length) return;
      const { testCase, repeat } = jobs[index];
      records[index] = await evaluateCase(testCase, repeat, options.connection, redact);
    }
  }));
  return records;
}
