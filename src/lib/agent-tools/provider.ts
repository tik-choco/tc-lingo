import { getPersistentNodeId } from "@tik-choco/mistai";
import { createProvider, fromSharedNodeScope, toolResult, type Provider, type ToolDefinition } from "@tik-choco/mistlib-mcp";
import { createMistNode, NODE_ID_STORAGE_KEY } from "../network";
import { confirmToolCall } from "./confirmToolCall";
import { lingoTools } from "./tools";

export const AGENT_TOOLS_NAMESPACE = "tc-lingo";

let provider: Provider | null = null;

/** Creates the page's provider once. It connects only after the user has paired this site. */
export function startAgentTools(): Provider | null {
  if (provider) return provider;
  let instance: Provider | undefined;
  try {
    instance = createProvider({
      namespace: AGENT_TOOLS_NAMESPACE,
      title: "TC Lingo",
      transport: fromSharedNodeScope(id => createMistNode(id), getPersistentNodeId(NODE_ID_STORAGE_KEY)),
      confirm: request => confirmToolCall({
        tool: request.name,
        title: request.definition.title ?? request.name,
        arguments: request.arguments,
      }, request.signal),
    });
    for (const tool of lingoTools) {
      instance.registerTool(tool.name, tool.definition as unknown as ToolDefinition, async (args, ctx) => toolResult(await tool.handler(args, ctx)));
    }
    provider = instance;
  } catch (error) {
    void instance?.dispose().catch(disposeError => console.warn("[agent-tools] provider cleanup failed", disposeError));
    console.warn("[agent-tools] provider unavailable", error);
    provider = null;
  }
  return provider;
}
