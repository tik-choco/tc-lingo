// Run npm run build, then npm run test:mobile-a11y with Playwright Chromium available.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";
import "./ts-loader.mjs";
const { aiMessages } = await import("../src/i18n/ai.ts");

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const locales = [
  {
    locale: "ja", openCards: "カードで語句を登録", addCard: "カードを追加", start: "先に添削例を見る", reading: "読む", practice: "練習",
    sample: "サンプルを試す", reveal: "添削例を見る",
    original: "昨日は図書館に行きます。",
    correction: "昨日は図書館に行きました。",
    explanation: "「昨日」の出来事なので、「行きます」を過去形の「行きました」にします。",
  },
  {
    locale: "en", openCards: "Add words in Cards", addCard: "Add card", start: "Try a sample first", reading: "Reading", practice: "Practice",
    sample: "Try a sample", reveal: "Show sample correction",
    original: "Yesterday I go to the library.",
    correction: "Yesterday I went to the library.",
    explanation: "Use “went,” the past tense of “go,” because this happened yesterday.",
  },
  {
    locale: "zh-CN", openCards: "去卡片添加词句", addCard: "添加卡片", start: "先看批改示例", reading: "阅读", practice: "练习",
    sample: "试用示例", reveal: "查看批改示例",
    original: "我在图书馆昨天看书。",
    correction: "我昨天在图书馆看书。",
    explanation: "这里先说时间“昨天”，再说地点“在图书馆”，语序更自然。",
  },
  {
    locale: "zh-TW", openCards: "前往卡片新增詞句", addCard: "新增卡片", start: "先看批改範例", reading: "閱讀", practice: "練習",
    sample: "試用範例", reveal: "查看批改範例",
    original: "我在圖書館昨天看書。",
    correction: "我昨天在圖書館看書。",
    explanation: "這裡先說時間「昨天」，再說地點「在圖書館」，語序更自然。",
  },
];

async function assertButtonNames(page, state) {
  const violations = await page.evaluate(async () => {
    const { violations } = await window.axe.run({
      runOnly: { type: "rule", values: ["button-name"] },
    });
    return violations.flatMap(({ nodes }) => nodes.map(({ target }) => target.join(" ")));
  });
  assert.equal(violations.length, 0, `${state}: axe button-name violation on ${violations.join(", ")}`);
}

test("mobile button names in the production build", async (t) => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const appUrl = server.resolvedUrls.local[0];
  const origin = new URL(appUrl).origin;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const { locale, openCards, addCard, start, reading, practice, sample, reveal, original, correction, explanation } of locales) {
    await t.test(locale, async (t) => {
      const context = await browser.newContext({
        locale,
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        serviceWorkers: "block",
        bypassCSP: true, // axe is injected as an inline script; csp.browser.mjs covers the policy.
      });
      t.after(() => context.close());
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await context.routeWebSocket("**/*", (route) => route.close());

      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(appUrl);
      const onboarding = page.getByRole("dialog");
      const startButton = onboarding.getByRole("button", { name: start, exact: true });
      await startButton.waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), locale);
      await page.addScriptTag({ path: axePath });
      await assertButtonNames(page, "Onboarding");

      const closeButton = onboarding.locator("button.ob-close");
      await closeButton.waitFor({ state: "visible" });
      const originalName = await closeButton.evaluate((button) => {
        const name = button.getAttribute("aria-label");
        const title = button.getAttribute("title");
        button.removeAttribute("aria-label");
        button.removeAttribute("title");
        return { name, title };
      });
      await assert.rejects(assertButtonNames(page, "Onboarding fixture"), {
        code: "ERR_ASSERTION",
        message: /axe button-name violation on .*\.ob-close/,
      });
      await closeButton.evaluate((button, { name, title }) => {
        if (name !== null) button.setAttribute("aria-label", name);
        if (title !== null) button.setAttribute("title", title);
      }, originalName);

      const focused = page.locator(":focus");
      await onboarding.and(focused).waitFor();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await startButton.and(focused).waitFor();
      await page.keyboard.press("Enter");
      await onboarding.waitFor({ state: "hidden" });
      const sampleToggle = page.getByText(sample, { exact: true });
      const samplePanel = page.getByRole("main").locator("details").filter({ has: sampleToggle });
      const sourceText = samplePanel.locator("p").filter({ hasText: original });
      const revealToggle = samplePanel.getByText(reveal, { exact: true });
      const correctedText = samplePanel.getByText(correction, { exact: true });
      const explanationText = samplePanel.getByText(explanation, { exact: true });

      await sourceText.waitFor({ state: "visible" });
      assert.equal(await sourceText.textContent(), original);
      assert.equal(await samplePanel.getByRole("textbox").count(), 0);
      await correctedText.waitFor({ state: "visible" });
      await explanationText.waitFor({ state: "visible" });
      await correctedText.and(focused).waitFor();
      await revealToggle.click();
      await correctedText.waitFor({ state: "hidden" });
      await explanationText.waitFor({ state: "hidden" });
      await revealToggle.click();
      await correctedText.waitFor({ state: "visible" });
      await explanationText.waitFor({ state: "visible" });

      const nav = page.getByRole("navigation");
      await nav.getByRole("button", { name: reading, exact: true }).click();
      // Without an LLM connection, Reading leads to manual card entry.
      await assertButtonNames(page, "Reading");
      await page.getByRole("button", { name: openCards, exact: true }).click();
      await page.getByRole("button", { name: addCard, exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "#/cards");
      await nav.getByRole("button", { name: practice, exact: true }).click();
      await sourceText.waitFor({ state: "hidden" });
      await sampleToggle.press("Enter");
      await sourceText.waitFor({ state: "visible" });
      await sampleToggle.and(focused).waitFor();
      assert.equal(await sourceText.textContent(), original);
      assert.equal(await samplePanel.getByRole("textbox").count(), 0);
      await correctedText.waitFor({ state: "hidden" });
      await explanationText.waitFor({ state: "hidden" });
      await revealToggle.press("Enter");
      await correctedText.waitFor({ state: "visible" });
      await explanationText.waitFor({ state: "visible" });
      await revealToggle.and(focused).waitFor();
      await assertButtonNames(page, "Practice");

      // The connection guide and field labels say who receives the text.
      const ai = aiMessages[locale];
      await page.goto(new URL("#/settings", appUrl).href);
      await page.getByRole("tab", { name: ai["ai-settings"], exact: true }).click();
      const guide = page.locator("details.ai-connection-guide");
      for (const key of ["http", "room", "random", "trust", "next"]) {
        await guide.getByText(ai[`ai-connection-guide-${key}`]).waitFor({ state: "visible" });
      }
      await page.locator(".connection-add-button").click();
      const popup = page.locator(".connection-popup");
      await popup.getByRole("tab").nth(0).click();
      await popup.getByLabel(ai["ai-connection-url-label"], { exact: true }).waitFor({ state: "visible" });
      await popup.getByRole("tab").nth(1).click();
      await popup.locator("label", { hasText: ai["ai-connection-room-id-label"] })
        .locator(".connection-room-id").waitFor({ state: "visible" });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "AI settings overflow");
      await assertButtonNames(page, "AI settings");
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "hidden" });
    });
  }
});
