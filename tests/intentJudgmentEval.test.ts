import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGES, loadCases, validateCases } from "../evals/intent-judgment/cases";
import type { IntentCase, Label } from "../evals/intent-judgment/cases";
import { calculateMetrics, misjudgmentsMarkdown, summaryMarkdown } from "../evals/intent-judgment/metrics";
import type { EvalRecord } from "../evals/intent-judgment/metrics";
import { createRedactor, parseEnv, resolveOptions } from "../evals/intent-judgment/options";
import { runCases } from "../evals/intent-judgment/runner";
import { levelInstruction } from "../src/lib/level";

vi.mock("../src/lib/network", () => ({
  requestNetworkChat: () => { throw new Error("Unexpected room request"); },
}));

const cases = loadCases();
const credentials = {
  EVAL_LLM_BASE_URL: "https://example.invalid/v1",
  EVAL_LLM_API_KEY: "mock-secret",
  EVAL_LLM_MODEL: "mock/model",
};

afterEach(() => vi.unstubAllGlobals());

describe("intent evaluation dataset and configuration", () => {
  it("validates all cases and the intended coverage", () => {
    expect(cases).toHaveLength(60);
    expect(LANGUAGES).toEqual({ targetLanguage: "English", nativeLanguage: "Japanese" });
    const explain = cases.filter(c => c.kind === "explain" && c.call === "feedback");
    const condense = cases.filter(c => c.kind === "condense" && c.call === "feedback");
    const retry = cases.filter(c => c.call === "retry");
    expect(explain).toHaveLength(36);
    expect(condense).toHaveLength(16);
    expect(retry).toHaveLength(8);
    expect(new Set(explain.map(c => c.intent)).size).toBeGreaterThanOrEqual(8);
    expect(new Set(explain.map(c => c.scene)).size).toBe(7);
    expect(explain.filter(c => c.category === "grammar-errors-yes" && c.expected === "yes")).toHaveLength(8);
    expect(cases.filter(c => c.accept).length / cases.length).toBeLessThan(0.15);
    for (const c of cases.filter(c => c.kind === "condense")) {
      const words = c.sourceText.split(/\s+/).length;
      expect(words, c.id).toBeGreaterThanOrEqual(50);
      expect(words, c.id).toBeLessThanOrEqual(90);
    }
    const retryCondense = retry.filter(c => c.kind === "condense");
    expect(retryCondense.length).toBeGreaterThanOrEqual(2);
    for (const c of retryCondense) {
      const words = c.retryPrompt.split("\n")[0].split(/\s+/).length;
      expect(words, c.id).toBeGreaterThanOrEqual(30);
      expect(words, c.id).toBeLessThanOrEqual(50);
    }
  });

  it("rejects malformed fields, invalid accept lists and duplicate IDs", () => {
    const initial = cases[0];
    const condense = cases.find(c => c.kind === "condense")!;
    const retry = cases.find(c => c.call === "retry")!;
    for (const bad of [
      { ...initial, kind: "unknown" }, { ...initial, scene: "unknown" },
      { ...initial, intent: "unknown" }, { ...initial, expected: "" },
      { ...initial, accept: ["no", "partial"] }, { ...initial, accept: ["yes", "invalid"] },
      { ...initial, call: "unknown" }, { ...initial, learnerText: "" },
      { ...condense, sourceText: "" }, { ...condense, intent: "plan" },
      { ...retry, retryPrompt: "" },
    ]) expect(() => validateCases([bad])).toThrow("Invalid case");
    expect(() => validateCases([initial, initial])).toThrow("unique id");
  });

  it("returns a skip decision before validating options when credentials are absent", () => {
    expect(resolveOptions({ EVAL_REPEATS: "bad" })).toEqual({
      missing: ["EVAL_LLM_BASE_URL", "EVAL_LLM_API_KEY", "EVAL_LLM_MODEL"],
    });
    expect(resolveOptions({ ...credentials, EVAL_LLM_API_KEY: " " })).toEqual({
      missing: ["EVAL_LLM_API_KEY"],
    });
    const { options } = resolveOptions(parseEnv([
      "# comment", "EVAL_LLM_BASE_URL = 'https://example.invalid/v1'",
      'EVAL_LLM_API_KEY="mock=secret"', "EVAL_LLM_MODEL=mock/model", "OTHER=ignored",
    ].join("\n")));
    expect(options).toMatchObject({
      connection: { kind: "api", target: { apiKey: "mock=secret", model: "mock/model", reasoningEffort: "none" } },
      repeats: 1, concurrency: 3, filter: "",
    });
    expect(() => resolveOptions({ ...credentials, EVAL_CONCURRENCY: "0" })).toThrow("EVAL_CONCURRENCY");
    expect(() => resolveOptions({ ...credentials, EVAL_REASONING_EFFORT: "invalid" })).toThrow("EVAL_REASONING_EFFORT");
  });
});

function record(testCase: IntentCase, repeat: number, predicted: Label | null): EvalRecord {
  return {
    ...testCase, repeat, predicted, reasons: "Mock reasons", latencyMs: 12,
    parseError: predicted === null ? "Mock parse error" : null, requestError: null,
  };
}

describe("evaluation metrics", () => {
  it("handles accepted alternate labels, canonical diagnostics, failures and consistency", () => {
    const yes = cases[0];
    const partial = { ...cases[1], expected: "partial" as const, accept: ["partial", "yes"] as Label[], category: "borderline" };
    const no1 = { ...cases[2], expected: "no" as const, category: "no" };
    const no2 = { ...cases[3], expected: "no" as const, category: "no" };
    const records = [
      record(yes, 1, "yes"), record(yes, 2, "no"),
      record(partial, 1, "yes"), record(partial, 2, "yes"),
      record(no1, 1, "yes"), record(no1, 2, null),
      record(no2, 1, "no"), record(no2, 2, "no"),
    ];
    const metrics = calculateMetrics(records);
    expect(metrics).toMatchObject({
      total: 8, correct: 5, accuracy: 5 / 8,
      confusion: {
        yes: { yes: 1, partial: 0, no: 1 },
        partial: { yes: 2, partial: 0, no: 0 },
        no: { yes: 1, partial: 0, no: 2 },
      },
      perLabel: {
        yes: { precision: 1 / 4, recall: 1 / 2, support: 2, predicted: 4 },
        partial: { precision: null, recall: 0, support: 2, predicted: 0 },
        no: { precision: 2 / 3, recall: 2 / 4, support: 4, predicted: 3 },
      },
      perCategory: {
        "clean-yes": { accuracy: 0.5, total: 2, correct: 1 },
        borderline: { accuracy: 1, total: 2, correct: 2 },
        no: { accuracy: 0.5, total: 4, correct: 2 },
      },
      severeErrors: { yesToNo: 1, noToYes: 1, total: 2 },
      consistency: { repeatedCases: 4, consistentCases: 2, fraction: 0.5 },
      parseFailures: 1, requestFailures: 0,
    });
    const summary = summaryMarkdown(metrics);
    expect(summary).toContain("62.5%");
    const report = misjudgmentsMarkdown(records);
    expect(report).toContain(yes.learnerText);
    expect(report).toContain("Mock reasons");
    expect(report).toContain("Mock parse error");
    expect(report).not.toContain(partial.id);
    expect(calculateMetrics([records[0]]).consistency.fraction).toBeNull();
    expect(calculateMetrics([record(yes, 1, null), record(yes, 2, null)]).consistency.fraction).toBe(0);
  });
});

describe("mocked HTTP evaluation", () => {
  function mockResponse(content: string): Response {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  it("calls all four app feedback paths and collects the app's parsed judgments", async () => {
    const selected = [
      cases.find(c => c.kind === "explain" && c.call === "feedback")!,
      cases.find(c => c.kind === "condense" && c.call === "feedback")!,
      cases.find(c => c.kind === "explain" && c.call === "retry")!,
      cases.find(c => c.kind === "condense" && c.call === "retry")!,
    ];
    const { options } = resolveOptions({ ...credentials, EVAL_REPEATS: "2", EVAL_REASONING_EFFORT: "low", EVAL_CONCURRENCY: "2" });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    expect(levelInstruction("English")).toBe("");
    let active = 0;
    let peak = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://example.invalid/v1/chat/completions");
      expect(init.headers).toMatchObject({ Authorization: "Bearer mock-secret" });
      const body = JSON.parse(init.body as string);
      expect(body).toMatchObject({ model: "mock/model", stream: true, reasoning_effort: "low" });
      const [system, user] = body.messages;
      expect(system.role).toBe("system");
      expect(system.content).toContain("intentAchieved");
      expect(system.content).toContain("Japanese");
      expect(system.content).not.toContain("CEFR");
      const payload = JSON.parse(user.content);
      const c = selected.find(c => c.learnerText === (payload.learnerText ?? payload.retryAnswer))!;
      expect(c).toBeDefined();
      expect(payload).toMatchObject({ topicPrompt: c.topicPrompt, intent: c.intent, scene: c.scene });
      if (c.kind === "condense") expect(payload).toMatchObject({ kind: "condense", sourceText: c.sourceText });
      if (c.call === "retry") expect(payload).toMatchObject({ retryPrompt: c.retryPrompt, retryAnswer: c.learnerText });
      expect(payload).not.toHaveProperty("expected");
      expect(payload).not.toHaveProperty("accept");
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      const response = JSON.stringify({ corrected: "Mock correction", reasons: "Mock reasons", intentAchieved: c.expected });
      return mockResponse("```json\n" + response + "\n```");
    });
    vi.stubGlobal("fetch", fetchMock);
    const records = await runCases(selected, options!);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(peak).toBe(2);
    expect(records.map(r => r.repeat)).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
    expect(records.every(r => r.predicted === r.expected && r.reasons === "Mock reasons" && r.latencyMs >= 0)).toBe(true);
    expect(calculateMetrics(records)).toMatchObject({ accuracy: 1, parseFailures: 0, requestFailures: 0, consistency: { fraction: 1 } });
  });

  it("counts actual parser errors and unjudged responses separately from sanitized HTTP errors", async () => {
    const { options } = resolveOptions({ ...credentials, EVAL_CONCURRENCY: "1" });
    const fetchMock = vi.fn()
      // Parse failures are retried once by the app, so each needs two responses.
      .mockResolvedValueOnce(mockResponse("not json"))
      .mockResolvedValueOnce(mockResponse("not json"))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ corrected: "Mock", intentAchieved: "YES", reasons: credentials.EVAL_LLM_API_KEY })))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ intentAchieved: "yes" })))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ intentAchieved: "yes" })))
      .mockResolvedValueOnce(new Response("mock-secret https://example.invalid/v1?token=private", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    const records = await runCases(cases.slice(0, 4), options!);
    expect(records.every(r => r.predicted === null)).toBe(true);
    expect(records.slice(0, 3).every(r => r.parseError)).toBe(true);
    expect(records[1].reasons).toBe("[redacted]");
    expect(records[3].requestError).toBe("UPSTREAM_HTTP_ERROR (HTTP 401)");
    expect(JSON.stringify(records)).not.toContain("mock-secret");
    expect(JSON.stringify(records)).not.toContain("token=private");
    expect(calculateMetrics(records)).toMatchObject({ accuracy: 0, parseFailures: 3, requestFailures: 1 });
    const withQuery = resolveOptions({ ...credentials, EVAL_LLM_BASE_URL: credentials.EVAL_LLM_BASE_URL + "?token=private" }).options!;
    const redacted = createRedactor(withQuery.connection)("mock-secret ?token=private private https://example.invalid/v1?token=private");
    expect(redacted).not.toContain("mock-secret");
    expect(redacted).not.toContain("private");
  });
});
