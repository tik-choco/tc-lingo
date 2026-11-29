import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpServer, toolResult, type ToolDefinition } from "@tik-choco/mistlib-mcp/mcp";
import { lingoTools } from "../src/lib/agent-tools/tools";
import { addCard, gradeCard, loadCards, setCardSuspended, subscribeCards } from "../src/lib/cards";
import { storageKey } from "../src/lib/storage";
import type { Card } from "../src/types";

const now = new Date("2026-11-20T12:00:00Z");
let values: Map<string, string>;

beforeEach(() => {
  values = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal("window", new EventTarget());
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function call(name: string, args: unknown, signal = new AbortController().signal) {
  return lingoTools.find((tool) => tool.name === name)!.handler(args, { signal });
}

function data(result: Awaited<ReturnType<typeof call>>) {
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return result.structuredContent as { cards: Card[]; card: Card; nextCursor: string | null };
}

describe("lingoTools", () => {
  it("registers every tool with the SDK schema validator", () => {
    const server = new McpServer({
      namespace: "tc-lingo",
      transport: { send() {}, onMessage: () => () => {} },
      confirm: () => false,
    });
    try {
      for (const tool of lingoTools) {
        expect(() => server.registerTool(tool.name, tool.definition as ToolDefinition,
          async (args, ctx) => toolResult(await tool.handler(args, ctx)))).not.toThrow();
      }
      expect(server.catalog()).toHaveLength(lingoTools.length);
    } finally {
      server.dispose();
    }
  });

  it("declares closed argument schemas and read/write annotations", () => {
    expect(lingoTools.map(({ name, definition }) => [name, definition.annotations])).toEqual([
      ["card_due", { readOnlyHint: true }],
      ["card_list", { readOnlyHint: true }],
      ["card_create", { readOnlyHint: false, destructiveHint: false }],
    ]);
    for (const tool of lingoTools) expect(tool.definition.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("returns due cards only, excludes suspended and future cards, and applies limit", async () => {
    const older = addCard({ front: "older", meaning: "old" });
    const future = addCard({ front: "future", meaning: "later" });
    gradeCard(future.id, "good", now);
    const suspended = addCard({ front: "suspended", meaning: "hidden" });
    setCardSuspended(suspended.id, true);
    vi.setSystemTime(new Date(now.getTime() + 1000));
    const recent = addCard({ front: "recent", meaning: "new" });
    expect(data(await call("card_due", {})).cards.map((card) => card.id)).toEqual([older.id, recent.id]);
    expect(data(await call("card_due", { limit: 1 })).cards.map((card) => card.id)).toEqual([older.id]);
  });

  it("filters by language deck and text and paginates without repeats", async () => {
    const cards = [
      addCard({ front: "Train", meaning: "railway vehicle", language: "English" }),
      addCard({ front: "Platform", meaning: "station", exampleSentence: "The train arrived.", language: "English" }),
      addCard({ front: "Rail", meaning: "TRAIN track" }),
    ];
    addCard({ front: "train", meaning: "other deck", language: "French" });
    addCard({ front: "book", meaning: "reading", language: "English" });
    const filters = { deck: "English", query: " tRaIn ", limit: 2 };
    const first = data(await call("card_list", filters));
    expect(first.cards).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = data(await call("card_list", { ...filters, cursor: first.nextCursor }));
    expect(second.cards).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect([...first.cards, ...second.cards].map((card) => card.id)).toEqual(cards.map((card) => card.id).sort());
    expect(data(await call("card_list", { query: "nonexistent" })).cards).toEqual([]);
  });

  it("creates through the card store with initial SRS fields, revision and subscription", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCards(listener);
    const input = { front: " train ", meaning: " railway ", language: "English", reading: "treɪn", exampleSentenceTranslation: "列車" };
    const { card } = data(await call("card_create", input));
    expect(card).toMatchObject({ front: "train", meaning: "railway", language: "English", reading: "treɪn", exampleSentenceTranslation: "列車", source: "manual",
      createdAt: now.toISOString(), updatedAt: now.toISOString(), dueAt: now.toISOString(), intervalDays: 0, easeFactor: 2.5, reps: 0, lapses: 0, suspended: false, lastReviewedAt: null });
    expect(loadCards()).toEqual([card]);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("rejects duplicates without overwriting data or scheduling state", async () => {
    const existing = addCard({ front: "Train", meaning: "old meaning", language: "English" });
    gradeCard(existing.id, "easy", now);
    const before = values.get(storageKey("cards-v1"));
    const listener = vi.fn();
    const unsubscribe = subscribeCards(listener);
    for (const language of ["English", ""]) {
      expect(await call("card_create", { front: " TRAIN ", meaning: "replacement", language })).toMatchObject({ isError: true });
    }
    expect(values.get(storageKey("cards-v1"))).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    const { card } = data(await call("card_create", { front: "Train", meaning: "French meaning", language: "French" }));
    expect(card.id).not.toBe(existing.id);
    expect(loadCards()[0]).toMatchObject({ id: existing.id, meaning: "old meaning", reps: 1 });
    unsubscribe();
  });

  it("rejects invalid arguments and unknown properties without writing cards", async () => {
    const invalid: [string, unknown][] = [
      ["card_due", null], ["card_due", []], ["card_due", new Date()], ["card_due", { limit: 0 }], ["card_due", { limit: 101 }],
      ["card_due", { limit: 1.5 }], ["card_due", { limit: "1" }], ["card_due", { extra: true }],
      ["card_list", { deck: 123 }], ["card_list", { deck: " " }], ["card_list", { query: false }],
      ["card_list", { cursor: 0 }], ["card_list", { cursor: "missing" }],
      ["card_create", { front: "x" }], ["card_create", { front: " ", meaning: "y" }],
      ["card_create", { front: "x", meaning: "  " }], ["card_create", { front: "x", meaning: "y", reading: null }],
      ["card_create", { front: "x", meaning: "y", id: "existing" }],
    ];
    for (const [name, args] of invalid) {
      const result = await call(name, args);
      expect(result, `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: true, content: [{ type: "text", text: expect.any(String) }] });
    }
    expect(values.has(storageKey("cards-v1"))).toBe(false);
  });

  it("does not create a card after cancellation or a failed persistence", async () => {
    const controller = new AbortController();
    controller.abort();
    const input = { front: "x", meaning: "y" };
    expect(await call("card_create", input, controller.signal)).toMatchObject({ isError: true });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
    expect(await call("card_create", input)).toMatchObject({ isError: true });
    expect(loadCards()).toEqual([]);
  });
});
