import { expect, it, vi } from "vitest";

vi.doMock("@tik-choco/mistai", async importOriginal => {
  const actual = await importOriginal<typeof import("@tik-choco/mistai")>();
  return { ...actual, createRoomConsumers: vi.fn(actual.createRoomConsumers) };
});
vi.mock("@tik-choco/mistlib-web", () => ({ MistNode: vi.fn() }));
vi.mock("../src/lib/mistBuildInfo", () => ({ captureMistBuildInfo: vi.fn(), markMistLoadError: vi.fn() }));
vi.mock("../src/i18n", () => ({ getUiLanguage: () => "en" }));

it("enables failover by default for room consumers", async () => {
  const { createRoomConsumers } = await import("@tik-choco/mistai");
  const { createMistNode } = await import("../src/lib/network");
  expect(createRoomConsumers).toHaveBeenCalledWith(createMistNode, expect.objectContaining({ retry: true }));
});
