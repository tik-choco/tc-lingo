import { createSharedNodeScope, createRoomConsumers, formatMistaiError, MESSAGES_EN, MESSAGES_JA, randomId } from "@tik-choco/mistai";
import type { ChatMessage, RoomChatOptions } from "@tik-choco/mistai";
import { configureNode, currentNodeId } from "@tik-choco/mistseed/node";
import { MistNode } from "@tik-choco/mistlib-web";
import { mistSignalingConfig } from "./mistSignaling";
import { captureMistBuildInfo, markMistLoadError } from "./mistBuildInfo";
import { getUiLanguage } from "../i18n";

// Only use mistseed for the tab identity and room leases. The existing
// mistai scope owns the page's single MistNode and its event callback.
function resolveNodeId() {
  // Plain HTTP development lacks randomUUID. Keep one page-local ID there.
  if (typeof crypto.randomUUID !== "function") return randomId();
  configureNode({ app: "tc-lingo", nodeIdKey: "tc-lingo-mistllm-node-id-v1" });
  return currentNodeId();
}
export const APP_NODE_ID = resolveNodeId();
export const createMistNode = createSharedNodeScope(id => {
  const node = new MistNode(id, mistSignalingConfig());
  const init = node.init.bind(node);
  node.init = async () => {
    try { await init(); captureMistBuildInfo(); }
    catch (error) { markMistLoadError(); throw error; }
  };
  return node;
});
export function createAppNode() {
  return createMistNode(APP_NODE_ID);
}
export const rooms = createRoomConsumers(createMistNode, {
  nodeId: APP_NODE_ID,
  retry: true,
  requestTimeoutMs: 120_000,
  providerWaitTimeoutMs: 30_000,
});
// Room chat carries task effort on llm_request and streams deltas directly.
export function requestNetworkChat(roomId: string, messages: ChatMessage[], model: string, reasoningEffort: string, onDelta?: RoomChatOptions["onDelta"]) {
  return rooms.requestRoomChat(roomId, messages, { model, reasoningEffort, onDelta });
}
export const requestNetworkTts = rooms.requestRoomTts;
export const requestNetworkStt = rooms.requestRoomStt;
// Only for image content parts (vision/OCR), /models and /embeddings.
export const requestNetworkOpenAi = rooms.requestRoomOpenAi;

export function localizeNetworkError(err: unknown, fallback: string): string {
  return formatMistaiError(err, getUiLanguage() === "ja" ? MESSAGES_JA : MESSAGES_EN, fallback);
}
