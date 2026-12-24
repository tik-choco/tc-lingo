import { addCard, dueCards, loadCards } from "../cards";
import type { Card } from "../../types";
import { createFields, dueFields, limit, listFields, toolSchemas } from "./schemas";
import type { Fields } from "./schemas";

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: object; isError?: boolean };
type Tool = {
  name: string;
  definition: {
    title: string;
    description: string;
    inputSchema: object;
    annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  };
  handler: (args: unknown, ctx: { signal: AbortSignal }) => Promise<ToolResult>;
};

function validate(args: unknown, fields: Fields, required: string[]): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected an arguments object.");
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Expected a plain arguments object.");
  const input = args as Record<string, unknown>;
  for (const key of required) {
    if (!Object.hasOwn(input, key)) throw new Error(`Missing required argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`Unexpected argument: ${key}.`);
    const field = fields[key];
    if (field.type === "string") {
      if (typeof value !== "string" || value.length < (field.minLength ?? 0) || (field.nonBlank && !value.trim())) {
        throw new Error(`Invalid string argument: ${key}.`);
      }
    } else if (typeof value !== "number" || !Number.isInteger(value) || value < field.minimum || value > field.maximum) {
      throw new Error(`Invalid integer argument: ${key} (${field.minimum}-${field.maximum}).`);
    }
  }
  return input;
}

function success(data: object): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function handler(fields: Fields, required: string[], run: (args: Record<string, unknown>, signal: AbortSignal) => object): Tool["handler"] {
  return async (args, { signal }) => {
    try {
      signal.throwIfAborted();
      const input = validate(args, fields, required);
      return success(run(input, signal));
    } catch (error) {
      return { content: [{ type: "text", text: signal.aborted ? "Tool call aborted." : error instanceof Error ? error.message : "Tool call failed." }], isError: true };
    }
  };
}

function pageLimit(args: Record<string, unknown>): number {
  return (args.limit as number | undefined) ?? limit.default;
}

function textKey(value: string): string {
  return value.trim().toLowerCase();
}

function matchesQuery(card: Card, query: string): boolean {
  return [card.front, card.reading, card.meaning, card.exampleSentence, card.exampleSentenceTranslation, card.context, card.cloze]
    .some((text) => textKey(text).includes(query));
}

export const lingoTools: Tool[] = [
  {
    name: "card_due",
    definition: {
      title: "Due cards",
      description: "List cards due for review, excluding suspended cards, ordered by lapses and due date.",
      inputSchema: toolSchemas.card_due,
      annotations: { readOnlyHint: true },
    },
    handler: handler(dueFields, [], (args) => ({ cards: dueCards().slice(0, pageLimit(args)) })),
  },
  {
    name: "card_list",
    definition: {
      title: "List cards",
      description: "List cards with optional language deck and text filters. Pass nextCursor to retrieve the next page, or null indicates the last page.",
      inputSchema: toolSchemas.card_list,
      annotations: { readOnlyHint: true },
    },
    handler: handler(listFields, [], (args) => {
      const deck = (args.deck as string | undefined)?.trim();
      const query = textKey((args.query as string | undefined) ?? "");
      const cursor = args.cursor as string | undefined;
      const cards = loadCards().filter((card) => (!deck || !card.language || card.language === deck) && matchesQuery(card, query))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const start = cursor === undefined ? 0 : cards.findIndex((card) => card.id === cursor) + 1;
      if (cursor !== undefined && start === 0) throw new Error("Invalid or expired cursor.");
      const page = cards.slice(start, start + pageLimit(args));
      return { cards: page, nextCursor: start + page.length < cards.length ? page[page.length - 1].id : null };
    }),
  },
  {
    name: "card_create",
    definition: {
      title: "Create card",
      description: "Create a new SRS card without changing existing cards. Rejects duplicate fronts (case-insensitive) in the same language deck or overlapping unassigned cards.",
      inputSchema: toolSchemas.card_create,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler: handler(createFields, ["front", "meaning"], (args, signal) => {
      const input = args as Record<keyof typeof createFields, string | undefined>;
      const front = input.front!;
      const language = input.language?.trim() ?? "";
      if (loadCards().some((card) => textKey(card.front) === textKey(front) && (!language || !card.language || card.language === language))) {
        throw new Error("A card with this front already exists in the language deck.");
      }
      signal.throwIfAborted();
      const card = addCard({
        front, meaning: input.meaning!, language, reading: input.reading,
        exampleSentence: input.exampleSentence, exampleSentenceTranslation: input.exampleSentenceTranslation,
        context: input.context, cloze: input.cloze,
      }, { throwOnError: true });
      return { card };
    }),
  },
];
