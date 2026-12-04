import { MistaiError } from "@tik-choco/mistai";
import { toChildArray } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { afterEach, expect, it, vi } from "vitest";
import { GrammarExplain } from "../src/components/GrammarExplain";
import { applyUiLanguageForNative } from "../src/i18n";
import { requestGrammarExplanation } from "../src/lib/grammar";
import { chatJson } from "../src/lib/llm";
import type { LlmConnection } from "../src/lib/llmConnection";

const { useLlmConnection } = vi.hoisted(() => ({ useLlmConnection: vi.fn(() => ({ connection: {} as object | null })) }));

vi.mock("preact/hooks", () => ({ useState: vi.fn(), useLayoutEffect: vi.fn(), useRef: vi.fn() }));
vi.mock("../src/hooks/useLlmConnection", () => ({ useLlmConnection }));
vi.mock("../src/lib/grammar", { spy: true });
vi.mock("../src/lib/llm", () => ({ chatJson: vi.fn() }));
vi.mock("../src/lib/settings", () => ({ loadSettings: () => ({ nativeLanguage: "English" }) }));

afterEach(() => {
  applyUiLanguageForNative("English");
  vi.unstubAllGlobals();
});

it("hides the toggle when the grammar task has no connection", () => {
  useLlmConnection.mockReturnValueOnce({ connection: null });
  vi.mocked(useState)
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce(["idle", vi.fn()])
    .mockReturnValueOnce([[], vi.fn()])
    .mockReturnValueOnce(["", vi.fn()]);

  expect(GrammarExplain({ sentence: "Hello.", targetLanguage: "en" })).toBeNull();
  expect(useLlmConnection).toHaveBeenLastCalledWith("grammar");
});

it.each([
  ["English", "Try asking for a grammar explanation of another sentence."],
  ["Japanese", "別の文で文法解説を試してみましょう。"],
  ["Chinese (Simplified)", "试试查看另一句话的语法讲解吧。"],
  ["Chinese (Traditional)", "試試查看另一句話的語法講解吧。"],
])("suggests trying another sentence in %s when there are no grammar points", (language, guidance) => {
  applyUiLanguageForNative(language);
  vi.mocked(useState)
    .mockReturnValueOnce([true, vi.fn()])
    .mockReturnValueOnce(["loaded", vi.fn()])
    .mockReturnValueOnce([[], vi.fn()])
    .mockReturnValueOnce(["", vi.fn()]);

  const view = GrammarExplain({ sentence: "Hello.", targetLanguage: "en" });
  applyUiLanguageForNative("English");

  expect(toChildArray(view?.props.children)).toContainEqual(expect.objectContaining({
    props: expect.objectContaining({
      class: "grammar-explain-panel",
      children: expect.arrayContaining([expect.objectContaining({
        type: "p",
        props: expect.objectContaining({
          children: expect.stringContaining(guidance),
        }),
      })]),
    }),
  }));
});

const firstConnection: LlmConnection = { kind: "network", roomId: "first", model: "test-model", reasoningEffort: "none" };
const secondConnection: LlmConnection = { ...firstConnection, roomId: "second" };

it.each([
  ["sentence", "success", "Goodbye.", "en", firstConnection],
  ["sentence", "error", "Goodbye.", "en", firstConnection],
  ["language", "success", "Hello.", "fr", firstConnection],
  ["language", "error", "Hello.", "fr", firstConnection],
  ["connection", "success", "Hello.", "en", secondConnection],
  ["connection", "error", "Hello.", "en", secondConnection],
])("ignores a late response after a %s change when the old request ends in %s", async (_change, outcome, sentence, targetLanguage, connection) => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const previous = Promise.withResolvers<string>();
  const current = Promise.withResolvers<string>();
  const points = [{ pattern: "Current pattern", explanation: "Current explanation", example: "Current example" }];
  const chat = vi.mocked(chatJson).mockReset().mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const request = vi.mocked(requestGrammarExplanation).mockClear();

  const setExpanded = vi.fn();
  const setState = vi.fn();
  const setPoints = vi.fn();
  const setError = vi.fn();
  const version = { current: 0 };
  let dependencies: readonly unknown[] | undefined;
  let cleanup: ReturnType<Parameters<typeof useLayoutEffect>[0]>;
  vi.mocked(useRef).mockReturnValue(version);
  vi.mocked(useLayoutEffect).mockImplementation((effect, deps) => {
    if (dependencies && deps?.every((dep, index) => Object.is(dep, dependencies?.[index]))) return;
    cleanup?.();
    dependencies = deps;
    cleanup = effect();
  });

  function renderExplanation(sentence: string, targetLanguage: string, connection: LlmConnection) {
    useLlmConnection.mockReturnValueOnce({ connection });
    vi.mocked(useState)
      .mockReturnValueOnce([false, setExpanded])
      .mockReturnValueOnce(["idle", setState])
      .mockReturnValueOnce([[], setPoints])
      .mockReturnValueOnce(["", setError]);
    return GrammarExplain({ sentence, targetLanguage })?.props.children[0];
  }

  renderExplanation("Hello.", "en", firstConnection).props.onClick();
  expect(chat).toHaveBeenCalledExactlyOnceWith(firstConnection, expect.any(String), { sentence: "Hello." });
  renderExplanation("Hello.", "en", { ...firstConnection });
  renderExplanation(sentence, targetLanguage, connection);
  expect(setState.mock.calls).toEqual([["idle"], ["loading"], ["idle"]]);

  setState.mockClear();
  setPoints.mockClear();
  setError.mockClear();
  if (outcome === "success") previous.resolve(JSON.stringify({ points: [{ ...points[0], pattern: "Previous pattern" }] }));
  else previous.reject(new Error("Previous request failed"));
  await request.mock.results[0].value.catch(() => undefined);
  expect(setState).not.toHaveBeenCalled();
  expect(setPoints).not.toHaveBeenCalled();
  expect(setError).not.toHaveBeenCalled();

  renderExplanation(sentence, targetLanguage, connection).props.onClick();
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ sentence, targetLanguage, connection }));
  expect(chat).toHaveBeenNthCalledWith(2, connection, expect.any(String), { sentence });
  expect(setState).toHaveBeenCalledExactlyOnceWith("loading");
  setState.mockClear();
  setError.mockClear();

  if (connection === secondConnection && outcome === "error") {
    applyUiLanguageForNative("Japanese");
    current.reject(new MistaiError("REQUEST_TIMEOUT", "Current request timed out"));
    await request.mock.results[1].value.catch(() => undefined);
    expect(setError).toHaveBeenCalledExactlyOnceWith("リクエストがタイムアウトしました。");
    expect(setState).toHaveBeenCalledExactlyOnceWith("error");
  } else {
    current.resolve(JSON.stringify({ points }));
    await request.mock.results[1].value;
    expect(setPoints).toHaveBeenCalledExactlyOnceWith(points);
    expect(setState).toHaveBeenCalledExactlyOnceWith("loaded");
  }
});
