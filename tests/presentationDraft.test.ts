import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function openLink(hash: string) {
  const location = { pathname: "/tc-lingo/", search: "", hash };
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", {
    replaceState: (_state: unknown, _title: string, url: string) => {
      location.hash = new URL(url, "https://example.test").hash;
    },
  });
  return location;
}

const presenterLink = (params: Record<string, string>) =>
  `#/practice?${new URLSearchParams({ source: "presenter", ...params })}`;

beforeEach(() => {
  openLink("#/practice");
  vi.stubGlobal("localStorage", { getItem: () => null, removeItem: () => {} });
});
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

  it("reads the link Presenter opens once and removes the script from the URL", () => {
    const draft = { title: "発表 & Q&A?", script: "最初の 100% #1\n\nWhy? 1 + 1 = 2" };
    const location = openLink(presenterLink(draft));

    expect(takePresentationDraft()).toEqual(draft);
    expect(location.hash).toBe("#/practice");
    expect(takePresentationDraft()).toBeUndefined();
  });

  it("prefers the link and does not leave a shared record to reappear", () => {
    const records = storeRecord("tc-presenter", { title: "Old", script: "Old script" });
    openLink(presenterLink({ title: "New", script: "New script" }));

    expect(takePresentationDraft()).toEqual({ title: "New", script: "New script" });
    expect(records.has(key)).toBe(false);
    expect(takePresentationDraft()).toBeUndefined();
  });

  it("clears a Presenter link without a usable script", () => {
    const location = openLink(presenterLink({ title: "Talk", script: " \n " }));
    expect(takePresentationDraft()).toBeUndefined();
    expect(location.hash).toBe("#/practice");
  });

  it.each(["#/practice", "#/practice?title=Talk&script=Hi", "#/talk?source=presenter&title=Talk&script=Hi"])(
    "ignores %s", (hash) => {
      const location = openLink(hash);
      expect(takePresentationDraft()).toBeUndefined();
      expect(location.hash).toBe(hash);
    });
});
