import { toChildArray } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { expect, it, vi } from "vitest";
import { GrammarExplain } from "../src/components/GrammarExplain";
import { applyUiLanguageForNative } from "../src/i18n";
import { requestGrammarExplanation, type GrammarPoint } from "../src/lib/grammar";

const { useLlmConnection } = vi.hoisted(() => ({ useLlmConnection: vi.fn(() => ({ connection: {} as object | null })) }));

vi.mock("preact/hooks", () => ({ useState: vi.fn(), useLayoutEffect: vi.fn(), useRef: vi.fn() }));
vi.mock("../src/hooks/useLlmConnection", () => ({ useLlmConnection }));
vi.mock("../src/lib/grammar", () => ({ requestGrammarExplanation: vi.fn() }));
vi.mock("../src/lib/settings", () => ({ loadSettings: () => ({ nativeLanguage: "English" }) }));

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

it.each([
  ["Goodbye.", "en", "success"],
  ["Goodbye.", "en", "error"],
  ["Hello.", "fr", "success"],
  ["Hello.", "fr", "error"],
])("ignores an earlier %s / %s request's %s after switching context", async (sentence, targetLanguage, outcome) => {
  const previous = Promise.withResolvers<GrammarPoint[]>();
  const current = Promise.withResolvers<GrammarPoint[]>();
  const points = [{ pattern: "Current pattern", explanation: "Current explanation", example: "Current example" }];
  vi.mocked(requestGrammarExplanation).mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);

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

  function startExplanation(sentence: string, targetLanguage: string) {
    vi.mocked(useState)
      .mockReturnValueOnce([false, setExpanded])
      .mockReturnValueOnce(["idle", setState])
      .mockReturnValueOnce([[], setPoints])
      .mockReturnValueOnce(["", setError]);
    const view = GrammarExplain({ sentence, targetLanguage });
    view?.props.children[0].props.onClick();
  }

  startExplanation("Hello.", "en");
  startExplanation(sentence, targetLanguage);
  expect(requestGrammarExplanation).toHaveBeenLastCalledWith(expect.objectContaining({ sentence, targetLanguage }));
  expect(setState.mock.calls).toEqual([["idle"], ["loading"], ["idle"], ["loading"]]);

  setState.mockClear();
  setPoints.mockClear();
  setError.mockClear();
  if (outcome === "success") previous.resolve([]);
  else previous.reject(new Error("Previous request failed"));
  await previous.promise.catch(() => undefined);
  expect(setState).not.toHaveBeenCalled();
  expect(setPoints).not.toHaveBeenCalled();
  expect(setError).not.toHaveBeenCalled();

  current.resolve(points);
  await current.promise;
  expect(setPoints).toHaveBeenCalledExactlyOnceWith(points);
  expect(setState).toHaveBeenCalledExactlyOnceWith("loaded");
});
