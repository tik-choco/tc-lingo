import { toChildArray } from "preact";
import { useState } from "preact/hooks";
import { expect, it, vi } from "vitest";
import { GrammarExplain } from "../src/components/GrammarExplain";
import { applyUiLanguageForNative } from "../src/i18n";

vi.mock("preact/hooks", () => ({ useState: vi.fn(), useEffect: vi.fn() }));
vi.mock("../src/hooks/useLlmConnection", () => ({
  useLlmConnection: () => ({ connection: {} }),
}));
vi.mock("../src/lib/grammar", () => ({ requestGrammarExplanation: vi.fn() }));
vi.mock("../src/lib/llmConnection", () => ({ connectionForTask: vi.fn() }));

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
