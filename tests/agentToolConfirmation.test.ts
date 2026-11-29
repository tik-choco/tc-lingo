import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmToolCall } from "../src/lib/agent-tools/confirmToolCall";

vi.mock("../src/i18n", () => ({ t: (key: string) => key }));

 // Minimal dialog DOM for the Node test environment; real AbortSignal/EventTarget.
class ElementStub extends EventTarget {
  children: ElementStub[] = [];
  parent?: ElementStub;
  textContent = "";
  open = false;
  tagName: string;
  constructor(tag: string) { super(); this.tagName = tag; }
  setAttribute() {}
  focus() {}
  append(...children: ElementStub[]) {
    for (const child of children) { child.parent = this; this.children.push(child); }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = undefined;
  }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event("close")); }
  find(tag: string): ElementStub | undefined {
    if (this.tagName === tag) return this;
    for (const child of this.children) {
      const found = child.find(tag);
      if (found) return found;
    }
  }
}

let body: ElementStub;
const request = { tool: "create", title: "Create", arguments: { content: "x".repeat(500) + "complete tail" } };

beforeEach(() => {
  body = new ElementStub("body");
  vi.stubGlobal("document", {
    body, documentElement: { lang: "en" }, activeElement: null,
    createElement: (tag: string) => new ElementStub(tag),
  });
  vi.stubGlobal("HTMLElement", ElementStub);
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => vi.unstubAllGlobals());

describe("tool confirmation", () => {
  it("closes and resolves false on abort, rejects overlap, and accepts a later request", async () => {
    const controller = new AbortController();
    const first = confirmToolCall(request, controller.signal);
    const dialog = body.children[0];
    expect(dialog.open).toBe(true);
    expect(await confirmToolCall(request, new AbortController().signal)).toBe(false);
    expect(body.children).toEqual([dialog]);
    controller.abort();
    expect(dialog.open).toBe(false);
    expect(body.children).toHaveLength(0);
    await expect(first).resolves.toBe(false);

    const next = confirmToolCall(request, new AbortController().signal);
    expect(body.children).toHaveLength(1);
    body.children[0].children.at(-1)!.children[1].dispatchEvent(new Event("click"));
    await expect(next).resolves.toBe(true);
    expect(body.children).toHaveLength(0);
  });

  it("does not display an already-aborted prompt", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(confirmToolCall(request, controller.signal)).resolves.toBe(false);
    expect(body.children).toHaveLength(0);
  });

  it("keeps the compact preview and the complete formatted JSON in collapsed details", async () => {
    const controller = new AbortController();
    const confirmation = confirmToolCall(request, controller.signal);
    const dialog = body.children[0];
    try {
      const details = dialog.find("details")!;
      expect(details.open).toBe(false);
      expect(details.find("summary")?.textContent).toBeTruthy();
      expect(details.find("pre")?.textContent).toBe(JSON.stringify(request.arguments, null, 2));
      expect(dialog.children[3].textContent).toHaveLength(401);
      expect(dialog.children[3].textContent).not.toContain("complete tail");
    } finally {
      controller.abort();
      await confirmation;
    }
  });
});
