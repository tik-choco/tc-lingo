// Run npm run build, then npm run test:csp with Playwright Chromium available.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("the production build works under its content security policy", async (t) => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => server.close());
  const appUrl = server.resolvedUrls.local[0];
  const origin = new URL(appUrl).origin;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "en" });
  // Never reach real relays, peers or AI providers.
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.routeWebSocket("**/*", (route) => route.close());
  await context.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      window.cspViolations.push(`${event.effectiveDirective} ${event.blockedURI}`));
    localStorage.setItem("tc-lingo:theme", "dark");
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const logs = [];
  const wasm = new Set();
  page.on("console", (message) => logs.push(message.text()));
  page.on("pageerror", (error) => logs.push(`pageerror: ${error.message}`));
  page.on("response", (response) => { if (response.url().endsWith(".wasm")) wasm.add(response.url()); });

  // The entry module is held back, so only the inline script can set the theme.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/assets/index-*.js", async (route) => { await held; await route.continue(); });
  await page.goto(appUrl, { waitUntil: "commit" });
  await page.locator("html[data-theme=dark]").waitFor({ state: "attached" });
  release();

  await page.getByRole("dialog").locator("button.ob-close").click();
  const tabs = page.getByRole("navigation").getByRole("button");
  assert.equal(await tabs.count(), 7);
  for (const tab of await tabs.all()) {
    await tab.click();
    await page.locator(".app-tab-active").and(tab).waitFor();
  }
  const seen = (pattern) => logs.some((line) => pattern.test(line));
  for (let i = 0; i < 100 && !seen(/^\[tc-lingo\] mistlib \d/); i++) await page.waitForTimeout(100);
  assert.ok(seen(/^\[tc-lingo\] mistlib \d/), "mistlib did not start");

  // Visit every settings section; one of them shows the agent-tools panel.
  const sections = page.locator("main [role=tab]");
  for (const section of await sections.all()) {
    await section.click();
    await page.waitForTimeout(200);
  }
  // Creating the shared identity writes to mistlib storage.
  await page.waitForFunction(() => localStorage.getItem("tc-shared-did-identity-cid-v1") !== null);
  t.diagnostic(`${await sections.count()} settings sections; wasm: ${[...wasm].map((url) => url.split("/").pop()).join(", ")}`);

  assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
  assert.deepEqual(logs.filter((line) => /agent-tools\]|Content Security Policy|pageerror/.test(line)), []);

  // The noise handshake only starts after pairing, so load its wasm directly.
  const { readdir } = await import("node:fs/promises");
  const noise = (await readdir(new URL("../dist/assets/", import.meta.url))).find((name) => /^noise_wasm.*\.wasm$/.test(name));
  assert.ok(noise);
  await page.evaluate(async (url) => { await WebAssembly.compileStreaming(fetch(url)); }, new URL(`assets/${noise}`, appUrl).href);
  // mistlib's storage hashing starts a worker from a Blob.
  assert.equal(await page.evaluate(() => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob(["postMessage('ok')"], { type: "text/javascript" }));
    const worker = new Worker(url);
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = () => reject(new Error("blob worker blocked"));
  })), "ok");
  assert.deepEqual(await page.evaluate(() => window.cspViolations), []);

  // The policy must actually be enforced: injected script and eval are blocked.
  const blocked = await page.evaluate(async () => {
    const script = document.createElement("script");
    script.textContent = "window.injected = true";
    document.head.append(script);
    // A string timer is evaluated in the page, unlike eval inside page.evaluate.
    setTimeout("window.evaluated = true", 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { injected: window.injected, evaluated: window.evaluated, violations: window.cspViolations.length };
  });
  assert.deepEqual(blocked, { injected: undefined, evaluated: undefined, violations: 2 });
});
