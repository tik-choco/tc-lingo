import { addCard, dueCards, loadCards } from "../cards";
import type { Card } from "../../types";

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

type Field = { type: "string"; description: string; minLength?: number; nonBlank?: boolean }
  | { type: "integer"; description: string; minimum: number; maximum: number; default: number };
type Fields = Record<string, Field>;

const limit = { type: "integer", description: "Maximum number of cards to return.", minimum: 1, maximum: 100, default: 50 } as const;
const dueFields = { limit } satisfies Fields;
const listFields = {
  limit,
  deck: { type: "string", description: "Target language name (e.g. English); includes unassigned cards.", minLength: 1, nonBlank: true },
  query: { type: "string", description: "Case-insensitive substring search across card text." },
  cursor: { type: "string", description: "The nextCursor returned by the previous page with the same filters.", minLength: 1, nonBlank: true },
} satisfies Fields;
const createFields = {
  front: { type: "string", description: "Word or phrase to learn.", minLength: 1, nonBlank: true },
  meaning: { type: "string", description: "Meaning or translation.", minLength: 1, nonBlank: true },
  language: { type: "string", description: "Target language name; omit to leave the card unassigned." },
  reading: { type: "string", description: "Pronunciation or reading aid." },
  exampleSentence: { type: "string", description: "Example sentence." },
  exampleSentenceTranslation: { type: "string", description: "Translation of the example sentence." },
  context: { type: "string", description: "Usage notes or context." },
  cloze: { type: "string", description: "Recall prompt with the target expression replaced by a blank." },
} satisfies Fields;

function schema(properties: Fields, required: string[] = []) {
  // nonBlank is a handler-only constraint; the SDK disallows regex keywords.
  const schemaProperties = Object.fromEntries(Object.entries(properties).map(([key, field]) => {
    if (field.type !== "string") return [key, field];
    const { nonBlank: _nonBlank, ...definition } = field;
    return [key, definition];
  }));
  return { type: "object", properties: schemaProperties, required, additionalProperties: false };
}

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
      inputSchema: schema(dueFields),
      annotations: { readOnlyHint: true },
    },
    handler: handler(dueFields, [], (args) => ({ cards: dueCards().slice(0, pageLimit(args)) })),
  },
  {
    name: "card_list",
    definition: {
      title: "List cards",
      description: "List cards with optional language deck and text filters. Pass nextCursor to retrieve the next page, or null indicates the last page.",
      inputSchema: schema(listFields),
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
      inputSchema: schema(createFields, ["front", "meaning"]),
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
