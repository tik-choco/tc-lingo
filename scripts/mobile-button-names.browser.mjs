// Run npm run build, then npm run test:mobile-a11y with Playwright Chromium available.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const locales = [
  { locale: "ja", start: "先に添削例を見る", edit: "例文を編集する" },
  { locale: "en", start: "Try a sample first", edit: "Edit the sample sentence" },
  { locale: "zh-CN", start: "先看批改示例", edit: "编辑例句" },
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

  for (const { locale, start, edit } of locales) {
    await t.test(locale, async (t) => {
      const context = await browser.newContext({
        locale,
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        serviceWorkers: "block",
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

      await startButton.click();
      await onboarding.waitFor({ state: "hidden" });
      await page.getByRole("main").getByRole("textbox", { name: edit, exact: true }).waitFor();
      await assertButtonNames(page, "Practice");
    });
  }
});
