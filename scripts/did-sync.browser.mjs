// Run npm run build, then npm run test:did-sync with Playwright Chromium available.
// Each scenario has two browser processes with throwaway identities that sync over
// real WebRTC, and relays of its own inside this process. Every other outside
// request is refused. docs/did-sync-check.md explains the steps and records results.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createDidIdentity, SHARED_DELEGATION_KEY, signDelegation } from "@tik-choco/mistai/identity";
import { isolatedArgs, LocalRelays } from "@tik-choco/mistseed/testing";
import { chromium } from "playwright";
import { preview } from "vite";

const TIMEOUT = 60_000;
// The app sends an edit 7 seconds after it is made. Wait longer before
// concluding that a card did not travel.
const QUIET = 10_000;

let server, url;
before(async () => {
  server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
  url = server.resolvedUrls.local[0];
});
after(() => server.close());

const nav = ({ page }, label) => page.getByRole("navigation").getByRole("button", { name: label, exact: true });
async function showSync(device) {
  await nav(device, "Settings").click();
  await device.page.getByRole("tab", { name: "Sync & backup" }).click();
}
const peers = ({ page }, count) => page.getByText(`Connected devices: ${count}`, { exact: true }).waitFor();
const toggleSync = ({ page }) => page.getByRole("switch", { name: "Sync automatically while open" }).click();
const nodeId = ({ page }) => page.evaluate(() => sessionStorage.getItem("tc-lingo-mistllm-node-id-v1"));
const linkCount = ({ page }) => page.evaluate(() => globalThis.__roomLinks.length);
const liveLinks = ({ page }, from = 0) => page.evaluate((from) =>
  globalThis.__roomLinks.slice(from).filter((link) => link.connectionState === "connected").length, from);
const fronts = ({ page }) => page.evaluate(() =>
  JSON.parse(localStorage.getItem("tc-lingo:cards-v1") ?? "[]").map((card) => card.front).sort());

async function addCard(device, front) {
  await nav(device, "Cards").click();
  await device.page.getByRole("button", { name: "Add card", exact: true }).click();
  await device.page.getByLabel("Word / phrase", { exact: true }).fill(front);
  await device.page.getByLabel("Meaning", { exact: true }).fill(`dummy meaning of ${front}`);
  await device.page.getByRole("button", { name: "Add", exact: true }).click();
  await showSync(device);
}

/** Opens nothing yet: both devices start in the state that pairing with `roots[i]` leaves. */
async function setup(t, roots) {
  const relays = new LocalRelays();
  const errors = [];
  const cards = [];
  async function device(name, root) {
    const identity = await createDidIdentity();
    const delegation = await signDelegation(root, identity.did);
    const browser = await chromium.launch({ args: isolatedArgs(url) });
    t.after(() => browser.close());
    const context = await browser.newContext({ locale: "en", serviceWorkers: "block" });
    await relays.isolate(context, url);
    // A reload keeps whatever the app has stored since.
    await context.addInitScript((entries) => {
      for (const [key, value] of entries) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }, [
      ["tc-lingo:onboarding-done", "1"],
      ["tc-lingo-did-identity-v1", JSON.stringify(identity)],
      [SHARED_DELEGATION_KEY, JSON.stringify(delegation)],
    ]);
    const result = { name, page: null };
    result.open = async () => {
      result.page = await context.newPage();
      result.page.setDefaultTimeout(TIMEOUT);
      result.page.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
      await result.page.goto(url);
      await showSync(result);
    };
    return result;
  }
  const devices = await Promise.all([device("a", roots[0]), device("b", roots[1])]);

  async function step(name, run) {
    const started = Date.now();
    try {
      await run();
      assert.deepEqual(errors, []);
    } catch (error) {
      for (const { name, page } of devices) {
        const state = await page?.evaluate(() => ({
          links: globalThis.__roomLinks.map((link) => link.connectionState),
          panel: document.querySelector(".did-sync-controls")?.nextElementSibling?.textContent,
        })).catch(() => "page unavailable");
        t.diagnostic(`${name}: ${JSON.stringify(state)}`);
      }
      t.diagnostic(`failed at "${name}"; ${relays.events} relay events; refused: ${[...relays.blocked].join(", ") || "none"}`);
      throw error;
    }
    t.diagnostic(`${name}: ${Date.now() - started} ms`);
  }
  async function connected() {
    for (const device of devices) {
      await peers(device, 1);
      assert.ok(await liveLinks(device) > 0, `${device.name} has no WebRTC link`);
    }
  }
  async function add(device, front) { await addCard(device, front); cards.push(front); }
  /** Every card added so far, and nothing else, is on both devices. */
  async function synced() {
    const want = JSON.stringify([...cards].sort());
    for (const { page } of devices) {
      await page.waitForFunction((want) => JSON.stringify(
        JSON.parse(localStorage.getItem("tc-lingo:cards-v1") ?? "[]").map((card) => card.front).sort()) === want, want);
    }
  }
  /** Each device's new card has to reach the other, so this needs both directions. */
  async function exchange(label) {
    for (const device of devices) await add(device, `dummy-${label}-${device.name}`);
    await synced();
  }
  async function connect() {
    await Promise.all(devices.map((device) => device.open()));
    await connected();
  }
  return { devices, relays, step, connected, connect, add, synced, exchange };
}

async function sameRoot() {
  const root = await createDidIdentity();
  return [root, root];
}

describe("automatic sync between two browsers", { concurrency: true, timeout: 5 * 60_000 }, () => {
  test("syncs both ways and catches up after sync is turned off and on", async (t) => {
    const { devices: [a, b], relays, step, connected, connect, add, synced, exchange } = await setup(t, await sameRoot());
    await step("connect", async () => {
      await connect();
      const ids = [await nodeId(a), await nodeId(b)];
      assert.ok(ids[0] && ids[1] && ids[0] !== ids[1], "each tab needs its own mistseed node ID");
    });
    await step("sync both ways", () => exchange("first"));
    await step("turn off on b", async () => {
      await toggleSync(b);
      await peers(a, 0);
      await add(a, "dummy-off-a");
      await add(b, "dummy-off-b");
      await a.page.waitForTimeout(QUIET);
      assert.deepEqual(await fronts(a), ["dummy-first-a", "dummy-first-b", "dummy-off-a"]);
      assert.deepEqual(await fronts(b), ["dummy-first-a", "dummy-first-b", "dummy-off-b"]);
    });
    await step("turn on again and catch up", async () => { await toggleSync(b); await connected(); await synced(); });
    await step("sync both ways again", () => exchange("again"));
    t.diagnostic(`refused requests: ${[...relays.blocked].join(", ") || "none"}`);
  });

  for (const [closing, staying] of [["b", "a"], ["a", "b"]]) {
    test(`reconnects after ${closing} is closed and opened again`, async (t) => {
      const { devices, step, connected, connect, add, synced, exchange } = await setup(t, await sameRoot());
      const closed = devices.find(({ name }) => name === closing);
      const stayed = devices.find(({ name }) => name === staying);
      await step("connect", connect);
      await step("sync both ways", () => exchange("first"));
      await step(`close ${closing}`, async () => {
        await closed.page.close();
        await peers(stayed, 0);
        await add(stayed, "dummy-while-closed");
      });
      await step(`open ${closing} and catch up`, async () => { await closed.open(); await connected(); await synced(); });
      await step("sync both ways again", () => exchange("again"));
    });

    test(`reconnects after ${closing} is reloaded`, async (t) => {
      const { devices, step, connected, connect, exchange } = await setup(t, await sameRoot());
      const reloaded = devices.find(({ name }) => name === closing);
      const stayed = devices.find(({ name }) => name === staying);
      await step("connect", connect);
      await step("sync both ways", () => exchange("first"));
      await step(`reload ${closing}`, async () => {
        const id = await nodeId(reloaded);
        // The old link can look connected for a while on the other side.
        const before = await linkCount(stayed);
        await reloaded.page.reload();
        await showSync(reloaded);
        await stayed.page.waitForFunction((from) =>
          globalThis.__roomLinks.slice(from).some((link) => link.connectionState === "connected"), before);
        await connected();
        assert.equal(await nodeId(reloaded), id, "a reload keeps the node ID");
      });
      await step("sync both ways again", () => exchange("again"));
    });
  }

  test("does not connect devices that are linked to different IDs", async (t) => {
    const { devices: [a, b], step } = await setup(t, [await createDidIdentity(), await createDidIdentity()]);
    await step("stay apart", async () => {
      await Promise.all([a.open(), b.open()]);
      for (const device of [a, b]) await device.page.getByText("Waiting for another linked device to open TC Lingo.").waitFor();
      await addCard(a, "dummy-other-a");
      await addCard(b, "dummy-other-b");
      await a.page.waitForTimeout(QUIET);
      for (const device of [a, b]) await peers(device, 0);
      assert.deepEqual(await fronts(a), ["dummy-other-a"]);
      assert.deepEqual(await fronts(b), ["dummy-other-b"]);
    });
  });
});
