import type { LlmConnection } from "../lib/llmConnection";

export function hasPracticeModel(connection: LlmConnection | null): connection is LlmConnection {
  return connection !== null;
}
