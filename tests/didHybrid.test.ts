import { createDidIdentity, signDelegation } from "@tik-choco/mistai/identity";
import type { DelegationV1, DidIdentity } from "@tik-choco/mistai/identity";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as legacyPeer from "./fixtures/did-sync-p256/didPeer";
import * as legacyProtocol from "./fixtures/did-sync-p256/didProtocol";
import { createDidPeer } from "../src/lib/sync/didPeer";
import { decodeDidMessage, HYBRID_SUITE, newChallenge } from "../src/lib/sync/didProtocol";
import { isHybridPeer } from "../src/lib/sync/hybridPeers";

const FRAME_LIMIT = 16 * 1024;
const mocks = vi.hoisted(() => ({ build: vi.fn(), merge: vi.fn() }));
vi.mock("../src/lib/sync/snapshot", () => ({ buildSyncSnapshot: mocks.build, mergeSyncSnapshot: mocks.merge }));

const current = { create: createDidPeer, decode: decodeDidMessage };
const old = { create: legacyPeer.createDidPeer, decode: legacyProtocol.decodeDidMessage } as unknown as typeof current;
type Wire = ReturnType<typeof JSON.parse>;
interface Frame { from: number; msg: Wire; size: number }

let root: DidIdentity, leaves: DidIdentity[], delegations: DelegationV1[];
let peers: ReturnType<typeof createDidPeer>[] = [];
beforeAll(async () => {
  root = await createDidIdentity();
  leaves = await Promise.all([createDidIdentity(), createDidIdentity()]);
  delegations = await Promise.all(leaves.map(leaf => signDelegation(root, leaf.did)));
});
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v),
  });
  // Several full 8 KiB chunks in each direction.
  mocks.build.mockReturnValue({ text: "学習".repeat(6_000) });
  mocks.merge.mockReturnValue(true);
});
afterEach(() => {
  for (const peer of peers) peer.close();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

/** Joins two devices over a link that serializes every message. `tamper`
 * edits a message in transit; returning nothing leaves it as it is. */
function connect(versions: (typeof current)[], tamper?: (msg: Wire, from: number) => Wire | void) {
  const frames: Frame[] = [];
  const synced = [0, 0];
  const failures: { side: number; error?: string; refused?: boolean }[] = [];
  peers = versions.map((version, side) => version.create({
    identity: leaves[side], delegation: delegations[side], changed() {},
    synced() { synced[side]++; },
    failed(error, refused) { failures.push({ side, error, refused }); },
    send(message) {
      const original = JSON.parse(JSON.stringify(message));
      const wire = JSON.stringify(tamper?.(original, side) ?? original);
      const bytes = new TextEncoder().encode(wire);
      frames.push({ from: side, msg: JSON.parse(wire), size: bytes.length });
      queueMicrotask(() => {
        const msg = versions[1 - side].decode(bytes);
        if (msg && msg.type !== "lingo_didsync_discover") peers[1 - side].receive(msg);
      });
    },
  }));
  const of = (type: string, from?: number) =>
    frames.filter(f => f.msg.type === "lingo_didsync_" + type && (from === undefined || f.from === from));
  return { frames, synced, failures, of };
}
async function until(check: () => void) { await vi.waitFor(check, { interval: 5, timeout: 5_000 }); }
/** Lets the handshake settle, including one round of retries. */
async function settle() {
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  await wait();
  for (const peer of peers) peer.tick(Date.now() + 3_000);
  await wait();
}
const strip = ({ kex: _, ...rest }: Wire) => rest;

it("connects two current devices with the hybrid method, within the frame limit", async () => {
  const link = connect([current, current]);
  await until(() => expect(link.synced.every(n => n >= 2)).toBe(true));
  expect(link.failures).toEqual([]);
  for (const type of ["hello", "auth"]) {
    expect(link.of(type).length).toBeGreaterThanOrEqual(2);
    expect(link.of(type).every(f => f.msg.kex.suite === HYBRID_SUITE)).toBe(true);
  }
  expect(link.of("sealed").length).toBeGreaterThan(6);
  expect(Math.max(...link.of("sealed").map(f => f.size))).toBeGreaterThan(8 * 1024);
  expect(Math.max(...link.frames.map(f => f.size))).toBeLessThanOrEqual(FRAME_LIMIT);
  expect(leaves.every(leaf => isHybridPeer(leaf.did))).toBe(true);
});

it.each([["old and current", [old, current]], ["current and old", [current, old]]])(
  "connects %s devices over P-256 and syncs both ways", async (_, versions) => {
    const link = connect(versions);
    await until(() => expect(link.synced.every(n => n >= 2)).toBe(true));
    expect(link.failures).toEqual([]);
    expect(link.of("auth").every(f => f.msg.kex === undefined)).toBe(true);
    expect(link.of("hello", versions.indexOf(current)).every(f => f.msg.kex)).toBe(true);
    expect(Math.max(...link.frames.map(f => f.size))).toBeLessThanOrEqual(FRAME_LIMIT);
    expect(leaves.some(leaf => isHybridPeer(leaf.did))).toBe(false);
  });

it("refuses P-256 from a device after a hybrid session, and still accepts the hybrid method", async () => {
  const first = connect([current, current]);
  await until(() => expect(first.synced.every(n => n >= 1)).toBe(true));
  for (const peer of peers) peer.close();
  const downgraded = connect([current, old]);
  await until(() => expect(downgraded.failures).toEqual([{ side: 0, error: "settings-did-outdated-peer", refused: true }]));
  await settle();
  expect(downgraded.of("sealed", 0)).toHaveLength(0);
  expect(downgraded.synced).toEqual([0, 0]);
  for (const peer of peers) peer.close();
  const again = connect([current, current]);
  await until(() => expect(again.synced.every(n => n >= 1)).toBe(true));
});

it.each([
  ["from both devices", () => true],
  ["from one device", (from: number) => from === 0],
])("does not fall back on first contact when the ML-KEM offer is removed %s", async (_, applies) => {
  const link = connect([current, current], (msg, from) => applies(from) ? strip(msg) : undefined);
  await settle();
  expect(link.of("hello").length).toBeGreaterThan(2);
  expect(link.of("sealed")).toHaveLength(0);
  expect(peers.some(peer => peer.ready)).toBe(false);
});

it("rejects a removed offer hidden behind replaced nonces", async () => {
  const real: string[] = [];
  const fake = ["A".repeat(22), "Q".repeat(22)];
  // Every unsigned field stays consistent, so only the signature can object.
  const link = connect([current, current], (msg, from) => {
    if (msg.type === "lingo_didsync_hello") {
      real[from] = msg.nonce;
      return { ...strip(msg), nonce: fake[from] };
    }
    if (msg.type === "lingo_didsync_auth") return { ...msg, ownNonce: fake[from], peerNonce: real[1 - from] };
  });
  await until(() => expect(link.failures.length).toBe(2));
  expect(link.of("auth").every(f => f.msg.kex === undefined)).toBe(true);
  expect(link.of("sealed")).toHaveLength(0);
});

it.each([
  ["ML-KEM key", "hello", async () => ({ kemPublic: (await newChallenge(leaves[0].did)).hello.kex!.kemPublic })],
  ["ciphertext", "auth", async () => ({ kemCiphertext: "A".repeat(1451) })],
])("rejects a replaced %s", async (_, type, replacement) => {
  const changed = await replacement();
  const link = connect([current, current], (msg, from) =>
    from === 0 && msg.type === "lingo_didsync_" + type ? { ...msg, kex: { ...msg.kex, ...changed } } : undefined);
  await until(() => expect(link.failures.some(f => f.side === 1)).toBe(true));
  await settle();
  expect(link.of("sealed", 1)).toHaveLength(0);
  expect(link.synced).toEqual([0, 0]);
  expect(leaves.some(leaf => isHybridPeer(leaf.did))).toBe(false);
});

it("rejects an altered encrypted message", async () => {
  const link = connect([current, current], (msg, from) => from === 0 && msg.type === "lingo_didsync_sealed"
    ? { ...msg, data: (msg.data[0] === "A" ? "B" : "A") + msg.data.slice(1) } : undefined);
  await until(() => expect(link.failures.some(f => f.side === 1)).toBe(true));
  expect(link.synced[1]).toBe(0);
});
