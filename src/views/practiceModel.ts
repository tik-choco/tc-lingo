import type { LlmConnection } from "../lib/llmConnection";

// Mistai resolves HTTP models even when their API key is empty.
// Room providers carry their credentials on the provider's side.
export function hasPracticeModel(connection: LlmConnection | null): connection is LlmConnection {
  return connection !== null && (connection.kind === "network" || connection.target.apiKey.trim() !== "");
}
