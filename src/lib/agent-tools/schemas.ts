// Also imported by vite-agent-schemas.ts at build time: keep this file free of
// browser and app imports.
type Field = { type: "string"; description: string; minLength?: number; nonBlank?: boolean }
  | { type: "integer"; description: string; minimum: number; maximum: number; default: number };
export type Fields = Record<string, Field>;

export const limit = { type: "integer", description: "Maximum number of cards to return.", minimum: 1, maximum: 100, default: 50 } as const;
export const dueFields = { limit } satisfies Fields;
export const listFields = {
  limit,
  deck: { type: "string", description: "Target language name (e.g. English); includes unassigned cards.", minLength: 1, nonBlank: true },
  query: { type: "string", description: "Case-insensitive substring search across card text." },
  cursor: { type: "string", description: "The nextCursor returned by the previous page with the same filters.", minLength: 1, nonBlank: true },
} satisfies Fields;
export const createFields = {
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

/** Every registered tool's schema must be listed here, or the production build
 * has no validator for it and registration fails. */
export const toolSchemas = {
  card_due: schema(dueFields),
  card_list: schema(listFields),
  card_create: schema(createFields, ["front", "meaning"]),
};
