import { mkdirSync, writeFileSync } from "node:fs";
import { test, vi } from "vitest";
import { LANGUAGES, loadCases } from "./cases";
import { calculateMetrics, misjudgmentsMarkdown, summaryMarkdown } from "./metrics";
import { createRedactor, readEvalEnv, resolveOptions } from "./options";
import { runCases } from "./runner";

// Only the *unused* room transport is stubbed; never initialize browser WASM
// or join a room from this Node-only evaluation.
vi.mock("../../src/lib/network", () => ({
  requestNetworkChat: () => { throw new Error("Room transport is disabled in the HTTP eval."); },
}));

test("live intentAchieved evaluation", async (context) => {
  const { missing, options } = resolveOptions(readEvalEnv());
  if (!options) {
    const message = `Intent eval skipped: missing ${missing.join(", ")}. Fill .env.eval (see .env.eval.example).`;
    console.log(message);
    context.skip(message);
    return;
  }
  const cases = loadCases().filter(testCase => testCase.id.includes(options.filter));
  if (!cases.length) throw new Error("EVAL_FILTER matched no cases.");
  const startedAt = new Date().toISOString();
  const redact = createRedactor(options.connection);
  const model = redact(options.connection.target.model);
  // Explicit empty storage: levelInstruction uses the app's unknown-level
  // default, irrespective of Node's optional persistent localStorage.
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  const fetchHttp = globalThis.fetch.bind(globalThis);
  // Bound individual HTTP requests (including stream consumption) so one
  // stalled provider doesn't prevent the rest of the results being saved.
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    fetchHttp(input, { ...init, signal: AbortSignal.timeout(180_000) }));
  try {
    const records = await runCases(cases, options);
    const metrics = calculateMetrics(records);
    const metadata = {
      startedAt, model, ...LANGUAGES, reasoningEffort: options.connection.target.reasoningEffort,
      repeats: options.repeats, concurrency: options.concurrency, filter: redact(options.filter),
      caseCount: cases.length,
    };
    const timestamp = startedAt.replace(/[:.]/g, "-");
    const safeModel = model.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "model";
    const directory = new URL("./results/", import.meta.url);
    const filename = `${timestamp}-${safeModel}`;
    const summary = summaryMarkdown(metrics);
    const heading = [
      "# Intent judgment evaluation",
      "",
      `Model: ${model}; reasoning effort: ${metadata.reasoningEffort}`,
      `Started: ${startedAt}; cases: ${cases.length}; repeats: ${options.repeats}; concurrency: ${options.concurrency}`,
      "",
    ].join("\n");
    mkdirSync(directory, { recursive: true });
    writeFileSync(new URL(`${filename}.json`, directory), JSON.stringify({ metadata, metrics, records }, null, 2) + "\n");
    writeFileSync(new URL(`${filename}.md`, directory), heading + "\n" + summary + "\n\n" + misjudgmentsMarkdown(records));
    console.log(heading + "\n" + summary + `\n\nReports: evals/intent-judgment/results/${filename}.{json,md}`);
  } finally {
    vi.unstubAllGlobals();
  }
});
