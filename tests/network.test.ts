import { afterEach, expect, it, vi } from "vitest";

vi.doMock("@tik-choco/mistai", async importOriginal => {
  const actual = await importOriginal<typeof import("@tik-choco/mistai")>();
  return { ...actual, createRoomConsumers: vi.fn(actual.createRoomConsumers) };
});
vi.mock("@tik-choco/mistlib-web", () => ({ MistNode: vi.fn(class {
  async init() {}
  onEvent() {}
  leaveRoom() {}
}) }));
vi.mock("../src/lib/mistBuildInfo", () => ({ captureMistBuildInfo: vi.fn(), markMistLoadError: vi.fn() }));
vi.mock("../src/i18n", () => ({ getUiLanguage: () => "en" }));

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("shares the mistseed tab ID with failover-enabled room consumers", async () => {
  const key = "tc-lingo-mistllm-node-id-v1";
  const getItem = vi.fn((name: string) => name === key ? "dummy-tab" : null);
  vi.stubGlobal("sessionStorage", { getItem });
  const getLocal = vi.fn(() => "dummy-old-profile");
  vi.stubGlobal("localStorage", { getItem: getLocal });
  const { createRoomConsumers } = await import("@tik-choco/mistai");
  const { MistNode } = await import("@tik-choco/mistlib-web");
  const { createAppNode, createMistNode, rooms } = await import("../src/lib/network");
  expect(createRoomConsumers).toHaveBeenCalledWith(createMistNode, expect.objectContaining({ retry: true }));
  const first = createAppNode();
  const second = rooms.nodeScope(rooms.nodeId!);
  await Promise.all([first.init(), second.init()]);
  expect(rooms.nodeId).toBe("dummy-tab");
  expect(getItem).toHaveBeenCalledWith(key);
  expect(getLocal).not.toHaveBeenCalledWith(key);
  expect(MistNode).toHaveBeenCalledExactlyOnceWith("dummy-tab", expect.anything());
  first.leaveRoom();
  second.leaveRoom();
});

it("keeps a single page ID when randomUUID is unavailable", async () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const { APP_NODE_ID, rooms } = await import("../src/lib/network");
  expect(APP_NODE_ID).toBeTruthy();
  expect(rooms.nodeId).toBe(APP_NODE_ID);
});
