import { LABELS } from "./cases";
import type { IntentCase, Label } from "./cases";

export interface EvalRecord extends IntentCase {
  repeat: number;
  predicted: Label | null;
  reasons: string;
  latencyMs: number;
  parseError: string | null;
  requestError: string | null;
}

export function isCorrect(record: EvalRecord): boolean {
  return record.predicted !== null && (record.accept ?? [record.expected]).includes(record.predicted);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator ? numerator / denominator : null;
}

function accuracy(records: readonly EvalRecord[]) {
  const correct = records.filter(isCorrect).length;
  return { total: records.length, correct, accuracy: ratio(correct, records.length) };
}

function groupedAccuracy(records: readonly EvalRecord[], key: "category" | "kind" | "call") {
  const values = [...new Set(records.map(record => record[key]))].sort();
  return Object.fromEntries(values.map(value => [value, accuracy(records.filter(record => record[key] === value))]));
}

/** Accuracy uses accept; class-specific diagnostics use the canonical labels.
 * Failures count as incorrect and missed expected labels, with no prediction
 * column in the 3x3 matrix. */
export function calculateMetrics(records: readonly EvalRecord[]) {
  const confusion: Record<Label, Record<Label, number>> = {
    yes: { yes: 0, partial: 0, no: 0 },
    partial: { yes: 0, partial: 0, no: 0 },
    no: { yes: 0, partial: 0, no: 0 },
  };
  const byId = new Map<string, EvalRecord[]>();
  for (const record of records) {
    if (record.predicted !== null) confusion[record.expected][record.predicted]++;
    const group = byId.get(record.id) ?? [];
    group.push(record);
    byId.set(record.id, group);
  }
  const repeated = [...byId.values()].filter(group => group.length > 1);
  const consistent = repeated.filter(group => group[0].predicted !== null &&
    group.every(record => record.predicted === group[0].predicted)).length;
  const perLabel = Object.fromEntries(LABELS.map(label => {
    const truePositive = confusion[label][label];
    const support = records.filter(record => record.expected === label).length;
    const predicted = records.filter(record => record.predicted === label).length;
    return [label, { support, predicted, precision: ratio(truePositive, predicted), recall: ratio(truePositive, support) }];
  }));
  const severeErrors = {
    yesToNo: confusion.yes.no,
    noToYes: confusion.no.yes,
    total: confusion.yes.no + confusion.no.yes,
  };
  return {
    ...accuracy(records),
    confusion,
    perLabel,
    perCategory: groupedAccuracy(records, "category"),
    perKind: groupedAccuracy(records, "kind"),
    perCall: groupedAccuracy(records, "call"),
    severeErrors,
    consistency: { repeatedCases: repeated.length, consistentCases: consistent, fraction: ratio(consistent, repeated.length) },
    parseFailures: records.filter(record => record.parseError !== null).length,
    requestFailures: records.filter(record => record.requestError !== null).length,
  };
}

export type Metrics = ReturnType<typeof calculateMetrics>;

function percent(value: number | null): string {
  return value === null ? "N/A" : `${(value * 100).toFixed(1)}%`;
}

function accuracyTable(title: string, rows: Metrics["perCategory"]): string {
  return [
    `### ${title}`,
    "",
    "| Group | Correct | Total | Accuracy |",
    "| --- | ---: | ---: | ---: |",
    ...Object.entries(rows).map(([name, row]) => `| ${name} | ${row.correct} | ${row.total} | ${percent(row.accuracy)} |`),
  ].join("\n");
}

export function summaryMarkdown(metrics: Metrics): string {
  return [
    `- Accuracy: **${percent(metrics.accuracy)}** (${metrics.correct}/${metrics.total})`,
    `- Severe errors: ${metrics.severeErrors.total} (yes → no: ${metrics.severeErrors.yesToNo}; no → yes: ${metrics.severeErrors.noToYes})`,
    `- Parse failures: ${metrics.parseFailures}`,
    `- Request failures: ${metrics.requestFailures}`,
    `- Repeat consistency: ${percent(metrics.consistency.fraction)} (${metrics.consistency.consistentCases}/${metrics.consistency.repeatedCases} repeated cases)`,
    "",
    "### Per-label precision and recall (canonical labels)",
    "",
    "| Label | Expected | Predicted | Precision | Recall |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...LABELS.map(label => {
      const row = metrics.perLabel[label];
      return `| ${label} | ${row.support} | ${row.predicted} | ${percent(row.precision)} | ${percent(row.recall)} |`;
    }),
    "",
    "### Confusion matrix (expected rows × predicted columns)",
    "",
    "| Expected \\ Predicted | yes | partial | no |",
    "| --- | ---: | ---: | ---: |",
    ...LABELS.map(label => `| ${label} | ${LABELS.map(predicted => metrics.confusion[label][predicted]).join(" | ")} |`),
    "",
    accuracyTable("Per-category accuracy", metrics.perCategory),
    "",
    accuracyTable("Per-kind accuracy", metrics.perKind),
    "",
    accuracyTable("Per-call accuracy", metrics.perCall),
  ].join("\n");
}

function quote(text: string): string {
  return text.split(/\r?\n/).map(line => `> ${line}`).join("\n");
}

export function misjudgmentsMarkdown(records: readonly EvalRecord[]): string {
  const incorrect = records.filter(record => !isCorrect(record));
  return [
    "## Misjudged cases (including failed calls)",
    "",
    ...(incorrect.length ? incorrect.flatMap(record => [
      `### ${record.id} — repeat ${record.repeat}`,
      "",
      `Expected: **${record.expected}**${record.accept ? ` (accept: ${record.accept.join(", ")})` : ""}; predicted: **${record.predicted ?? "unjudged"}**`,
      "",
      `Rubric: ${record.note}`,
      "",
      "Learner:",
      "",
      quote(record.learnerText),
      "",
      "Model reasons:",
      "",
      quote(record.reasons || "(none)"),
      "",
      ...(record.parseError || record.requestError ? ["Error:", "", quote(record.parseError ?? record.requestError!), ""] : []),
    ]) : ["None.", ""]),
  ].join("\n");
}
