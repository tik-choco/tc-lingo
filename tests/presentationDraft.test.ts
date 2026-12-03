import { afterEach, describe, expect, it, vi } from "vitest";
import { takePresentationDraft } from "../src/lib/presentationDraft";

const key = "tc-shared-presentation-script-v1";

function storeRecord(from: string, meta: Record<string, unknown>) {
  const records = new Map([[key, JSON.stringify({ from, meta, cid: "", updatedAt: "2026-12-03T00:00:00Z" })]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    removeItem: (key: string) => records.delete(key),
  });
  return records;
}

afterEach(() => vi.unstubAllGlobals());

describe("Presenter script handoff", () => {
  it("reads the Presenter payload once and preserves the multiline script for editing", () => {
    const draft = { title: "発表 & Q&A", script: "最初のスライド\n\nSecond slide + Q&A" };
    storeRecord("tc-presenter", draft);

    expect(takePresentationDraft()).toEqual(draft);
    expect(takePresentationDraft()).toBeUndefined();
  });

  it.each([
    ["tc-note", { title: "Talk", script: "A draft" }],
    ["tc-presenter", { title: "Talk", script: " \n " }],
    ["tc-presenter", { title: "Talk", script: 42 }],
  ] as const)("ignores an invalid record from %s", (from, meta) => {
    const records = storeRecord(from, meta);
    expect(takePresentationDraft()).toBeUndefined();
    expect(records.has(key)).toBe(true);
  });
});
