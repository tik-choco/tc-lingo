import { readFileSync } from "node:fs";
import type { LlmConnection } from "../../src/lib/llmConnection";
import type { ReasoningEffort } from "../../src/types";

const CREDENTIALS = ["EVAL_LLM_BASE_URL", "EVAL_LLM_API_KEY", "EVAL_LLM_MODEL"] as const;
const EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
type Env = Record<string, string | undefined>;

export interface EvalOptions {
  connection: Extract<LlmConnection, { kind: "api" }>;
  repeats: number;
  concurrency: number;
  filter: string;
}

/** Simple KEY=VALUE lines; whole-line comments and matching quotes are supported.
 * No interpolation or execution. Existing environment variables win. */
export function parseEnv(text: string): Env {
  const result: Env = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(EVAL_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const [, key, value] = match;
    result[key] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return result;
}

export function readEvalEnv(): Env {
  let file: Env = {};
  try {
    file = parseEnv(readFileSync(new URL("../../.env.eval", import.meta.url), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Could not read .env.eval.");
    }
  }
  return { ...file, ...process.env };
}

function positiveInt(env: Env, key: string, fallback: number): number {
  const value = env[key]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${key} must be a positive integer.`);
  }
  return number;
}

export function resolveOptions(env: Env): { missing: string[]; options?: never } | { options: EvalOptions; missing?: never } {
  const missing = CREDENTIALS.filter(key => !env[key]?.trim());
  if (missing.length) return { missing };
  const baseUrl = env.EVAL_LLM_BASE_URL!.trim();
  try {
    if (!["http:", "https:"].includes(new URL(baseUrl).protocol)) throw new Error();
  } catch {
    throw new Error("EVAL_LLM_BASE_URL must be an HTTP(S) URL.");
  }
  const effort = env.EVAL_REASONING_EFFORT?.trim() || "none";
  if (!EFFORTS.includes(effort as ReasoningEffort)) throw new Error("Invalid EVAL_REASONING_EFFORT.");
  return {
    options: {
      connection: {
        kind: "api",
        target: {
          providerId: "intent-eval",
          label: "Intent evaluation",
          baseUrl,
          apiKey: env.EVAL_LLM_API_KEY!.trim(),
          model: env.EVAL_LLM_MODEL!.trim(),
          reasoningEffort: effort,
        },
      },
      repeats: positiveInt(env, "EVAL_REPEATS", 1),
      concurrency: positiveInt(env, "EVAL_CONCURRENCY", 3),
      filter: env.EVAL_FILTER?.trim() ?? "",
    },
  };
}

/** Provider error bodies are never written; additionally redact configured
 * credentials and URL queries from any model-controlled text we retain. */
export function createRedactor(connection: EvalOptions["connection"]): (text: string) => string {
  const { apiKey, baseUrl } = connection.target;
  const url = new URL(baseUrl);
  const secrets = new Set([apiKey, baseUrl, url.search, url.search.slice(1), url.username, url.password]);
  for (const [, value] of url.searchParams) secrets.add(value);
  const tokens = [...secrets].filter(Boolean).flatMap(value => [value, encodeURIComponent(value)]).sort((a, b) => b.length - a.length);
  return text => {
    for (const token of tokens) text = text.split(token).join("[redacted]");
    return text.replace(/https?:\/\/[^\s"'<>()?]+\?[^\s"'<>()]*/gi, "[redacted URL]");
  };
}
