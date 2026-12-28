import {
  chunkBase64, createSharedNodeScope, EVENT_PEER_CONNECTED, EVENT_RAW, utf8ToBase64,
} from "@tik-choco/mistai";
import type { MistNodeLike } from "@tik-choco/mistai";
import {
  computePairingMac, createDidIdentity, pairingMacKey, saveDelegation, SHARED_DELEGATION_KEY, signDelegation,
} from "@tik-choco/mistai/identity";
import type { DidIdentity } from "@tik-choco/mistai/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateDidIdentity, SHARED_IDENTITY_CID, SHARED_IDENTITY_POINTER } from "../src/lib/did/identity";
import { getDidLink, pairDidDelegation } from "../src/lib/did/pairing";
import { loadSettings, saveSettings } from "../src/lib/settings";
import { saveJson } from "../src/lib/storage";
import { didRoomId, newChallenge, verifyAuth } from "../src/lib/sync/didProtocol";
import * as legacy from "./fixtures/did-sync-p256/didProtocol";
import { getDidSyncState, startDidSync, syncDidNow } from "../src/lib/sync/didSync";
import { getSyncState, startHostSync, stopSync } from "../src/lib/sync/session";
import { buildSyncSnapshot } from "../src/lib/sync/snapshot";

const mocks = vi.hoisted(() => ({ node: vi.fn(), get: vi.fn(), set: vi.fn() }));
vi.mock("../src/lib/network", () => ({
  APP_NODE_ID: "self", createAppNode: () => mocks.node("self"), createMistNode: mocks.node,
}));
vi.mock("../src/lib/mistStorage", () => ({ storageKvGet: mocks.get, storageKvSet: mocks.set }));

let root: DidIdentity, local: DidIdentity, remote: DidIdentity;
let stop: (() => void) | undefined;
let event: Parameters<MistNodeLike["onEvent"]>[0];
const packets: { to: string | null | undefined; room?: string; msg: ReturnType<typeof JSON.parse> }[] = [];
const join = vi.fn();
const leave = vi.fn();
function emit(room: string, msg: unknown, id = "remote") {
  event(EVENT_RAW, id, new TextEncoder().encode(JSON.stringify(msg)), room);
}
function changedKey(key: string) {
  window.dispatchEvent(Object.assign(new Event("storage"), { key }));
}
async function until(check: () => void) { await vi.waitFor(check, { interval: 5, timeout: 2_000 }); }

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
  [root, local, remote] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
  localStorage.setItem(SHARED_IDENTITY_CID, SHARED_IDENTITY_POINTER);
  mocks.get.mockResolvedValue(new TextEncoder().encode(JSON.stringify(local)));
  mocks.node.mockImplementation(createSharedNodeScope(() => ({
    onEvent(handler) { event = handler; }, init: async () => {}, joinRoom: join, leaveRoom: leave,
    sendMessage(to, bytes, _, room) { packets.push({ to, room, msg: JSON.parse(new TextDecoder().decode(bytes)) }); },
  })));
  invalidateDidIdentity();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  stopSync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  packets.length = 0;
  vi.resetAllMocks();
});

it("pairs with a normalized code on the shared node and observes unlink and expiry", async () => {
  stop = startDidSync();
  await until(() => expect(getDidLink().leafDid).toBe(local.did));
  expect(getDidSyncState().status).toBe("no-delegation");
  expect(join).not.toHaveBeenCalled();
  const code = "0123456789ABCDEF";
  const pairing = pairDidDelegation("o123-4567-89ab-cdef");
  await until(() => expect(packets.length).toBe(1));
  const { room, msg } = packets[0];
  expect(msg.app).toBe("tc-lingo");
  expect(msg.leaf).toBe(local.did);
  const delegation = await signDelegation(root, local.did, { ttlMs: 10_000 });
  const response = { v: 1, type: "tc-did-pair:response", nonce: msg.nonce, delegation };
  emit(room!, { ...response, mac: await computePairingMac(response, await pairingMacKey(code)) });
  await pairing;
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  expect(getDidLink().rootDid).toBe(root.did);
  expect(leave).toHaveBeenCalledWith(room);
  const didRoom = await didRoomId(root.did);
  expect(join).toHaveBeenCalledWith(didRoom);
  localStorage.removeItem(SHARED_DELEGATION_KEY);
  changedKey(SHARED_DELEGATION_KEY);
  expect(leave).toHaveBeenCalledWith(didRoom);
  expect(getDidSyncState().status).toBe("no-delegation");
  saveDelegation(delegation);
  changedKey(SHARED_DELEGATION_KEY);
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  await vi.advanceTimersByTimeAsync(11_000);
  expect(getDidLink().rootDid).toBeNull();
  expect(getDidSyncState().status).toBe("no-delegation");
});

it("recovers from a failed room join on the five-minute fallback and releases its handle on unmount", async () => {
  saveDelegation(await signDelegation(root, local.did));
  const room = await didRoomId(root.did);
  join.mockRejectedValueOnce(new Error("Offline"));
  stop = startDidSync();
  await until(() => expect(getDidSyncState().error).toBe("settings-did-connect-error"));
  expect(getDidSyncState().status).toBe("error");
  await vi.advanceTimersByTimeAsync(300_000);
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  expect(join).toHaveBeenCalledTimes(2);
  stop();
  stop = undefined;
  expect(leave).toHaveBeenCalledWith(room);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(join).toHaveBeenCalledTimes(2);
});

it("waits for room readiness and ignores a late join after the connection deadline", async () => {
  saveDelegation(await signDelegation(root, local.did));
  const room = await didRoomId(root.did);
  let finish!: () => void;
  join.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  stop = startDidSync();
  await until(() => expect(join).toHaveBeenCalledWith(room));
  expect(getDidSyncState().status).toBe("connecting");
  expect(packets).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(getDidSyncState().error).toBe("settings-did-connect-error");
  finish();
  await until(() => expect(leave).toHaveBeenCalledWith(room));
  expect(getDidSyncState().status).toBe("error");
  expect(packets).toHaveLength(0);
  syncDidNow();
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  expect(join).toHaveBeenCalledTimes(2);
  expect(packets.map(p => p.msg.type)).toEqual(["lingo_didsync_discover"]);
});

it("caps handshakes, discards unconfirmed work on disable and skips the room at the next startup", async () => {
  saveDelegation(await signDelegation(root, local.did));
  stop = startDidSync();
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  const room = await didRoomId(root.did);
  for (let i = 0; i < 40; i++) event(EVENT_PEER_CONNECTED, "peer-" + i, null, room);
  await until(() => expect(packets.filter(p => p.msg.type === "lingo_didsync_hello").length).toBe(16));
  expect(getDidSyncState().peerCount).toBe(0);
  saveSettings({ ...loadSettings(), didAutoSync: false });
  const count = packets.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(packets.length).toBe(count);
  stop();
  stop = startDidSync();
  await until(() => expect(getDidLink().rootDid).toBe(root.did));
  expect(join).toHaveBeenCalledTimes(1);
  expect(getDidSyncState().status).toBe("off");
});

// Pin the on-disk names independently of the current writers. Generate only
// disposable signing material, so no private key is checked into the fixture.
it.each(["kv", "mirror"])("resumes v1 auto-sync from the %s record without pairing again", async source => {
  const raw = JSON.stringify({
    did: local.did, method: "did:key", keyType: "Ed25519",
    publicKeyMultibase: local.publicKeyMultibase, privateKeyPkcs8: local.privateKeyPkcs8,
    // Older records omitted createdAt.
  });
  const kv = new Map<string, Uint8Array>();
  const key = "tc-shared-did-identity-v1";
  const pointer = "tc-shared-did-identity-cid-v1";
  const mirror = "tc-lingo-did-identity-v1";
  if (source === "kv") {
    localStorage.setItem(pointer, "kv:tc-shared-did-identity-v1");
    kv.set(key, new TextEncoder().encode(raw));
  } else {
    localStorage.removeItem(pointer);
    localStorage.setItem(mirror, raw);
  }
  mocks.get.mockImplementation(async (name: string) => kv.get(name));
  mocks.set.mockImplementation(async (name: string, bytes: Uint8Array) => { kv.set(name, bytes); });
  const { iat, exp, sig } = await signDelegation(root, local.did);
  const delegation = { v: 1, root: root.did, leaf: local.did, iat, exp, sig };
  localStorage.setItem("tc-shared-did-delegation-v1", JSON.stringify(delegation));

  stop = startDidSync();
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  expect(getDidLink()).toMatchObject({ leafDid: local.did, rootDid: root.did, delegation });
  expect(localStorage.getItem(pointer)).toBe("kv:tc-shared-did-identity-v1");
  expect(localStorage.getItem(mirror) === raw).toBe(true);
  expect(new TextDecoder().decode(kv.get(key)) === raw).toBe(true);
  expect(mocks.set).toHaveBeenCalledTimes(source === "kv" ? 0 : 1);
  const room = await didRoomId(root.did);
  expect(join).toHaveBeenCalledWith(room);
  expect(packets.map(p => p.msg)).toEqual([{ v: 1, type: "lingo_didsync_discover", reply: false }]);

  const peer = await newChallenge(remote.did);
  event(EVENT_PEER_CONNECTED, "remote", null, room);
  await until(() => expect(packets.some(p => p.msg.type === "lingo_didsync_hello")).toBe(true));
  const hello = packets.find(p => p.msg.type === "lingo_didsync_hello")!.msg;
  emit(room, peer.hello);
  await until(() => expect(packets.some(p => p.msg.type === "lingo_didsync_auth")).toBe(true));
  const auth = packets.find(p => p.msg.type === "lingo_didsync_auth")!.msg;
  expect(await verifyAuth(auth, peer.hello, hello, root.did)).toBe(true);
});

it("keeps a v1 delegation for another leaf intact and stays out of its room", async () => {
  const raw = JSON.stringify(await signDelegation(root, remote.did));
  localStorage.setItem("tc-shared-did-delegation-v1", raw);
  stop = startDidSync();
  await until(() => expect(getDidLink().leafDid).toBe(local.did));
  expect(getDidSyncState().status).toBe("no-delegation");
  expect(localStorage.getItem("tc-shared-did-delegation-v1")).toBe(raw);
  expect(join).not.toHaveBeenCalled();
  expect(packets).toHaveLength(0);
});

it("refuses a P-256-only session from a device that has used the hybrid method, without a handshake loop", async () => {
  const room = await didRoomId(root.did);
  saveDelegation(await signDelegation(root, local.did));
  localStorage.setItem("tc-lingo:did-sync-hybrid-v1:" + remote.did, "true");
  stop = startDidSync();
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  const sent = (type: string) => packets.filter(p => p.msg.type === type);
  const old = await legacy.newChallenge(remote.did);
  emit(room, old.hello);
  await until(() => expect(sent("lingo_didsync_auth").length).toBe(1));
  const auth = await legacy.signAuth(remote, await signDelegation(root, remote.did), old.hello,
    sent("lingo_didsync_hello")[0].msg);
  emit(room, auth);
  await until(() => expect(getDidSyncState().error).toBe("settings-did-outdated-peer"));
  const count = packets.length;
  for (let i = 0; i < 5; i++) {
    emit(room, old.hello);
    emit(room, auth);
    await vi.advanceTimersByTimeAsync(2_000);
  }
  expect(packets.length).toBe(count);
  expect(sent("lingo_didsync_sealed")).toHaveLength(0);
  expect(getDidSyncState().peerCount).toBe(0);
  // Reloading that device with a hybrid version starts a new handshake.
  emit(room, (await newChallenge(remote.did)).hello);
  await until(() => expect(sent("lingo_didsync_auth").some(p => p.msg.kex)).toBe(true));
});

it("requires mutual confirmation from a P-256-only device, syncs legacy levels in v1 chunks, resyncs and keeps QR operational", async () => {
  const room = await didRoomId(root.did);
  saveDelegation(await signDelegation(root, local.did));
  stop = startDidSync();
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  const baseline = "2025-01-01T00:00:00.000Z";
  const level = { language: "en", score: 0.5, samples: 4, override: "" };
  localStorage.setItem("tc-lingo:vault-baseline-v1", JSON.stringify(baseline));
  localStorage.setItem("tc-lingo:levels-v1", JSON.stringify([level]));
  startHostSync();
  await until(() => expect(getSyncState().phase).toBe("waiting"));
  const qr = getSyncState().roomId!;
  event(EVENT_PEER_CONNECTED, "remote", null, room);
  const sent = (type: string) => packets.filter(p => p.room === room && p.msg.type === type);
  await until(() => expect(sent("lingo_didsync_hello").length).toBe(1));
  const localHello = sent("lingo_didsync_hello")[0].msg;
  const challenge = await legacy.newChallenge(remote.did);
  emit(room, challenge.hello);
  await until(() => expect(sent("lingo_didsync_auth").length).toBe(1));
  expect(await legacy.verifyAuth(sent("lingo_didsync_auth")[0].msg, challenge.hello, localHello, root.did)).toBe(true);
  emit(room, { v: 1, type: "lingo_sync_hello" });
  expect(sent("lingo_didsync_sealed").length).toBe(0);
  emit(room, await legacy.signAuth(remote, await signDelegation(root, remote.did), challenge.hello, localHello));
  await until(() => expect(sent("lingo_didsync_sealed").length).toBe(1));
  const key = await legacy.deriveSessionKey(challenge.privateKey, challenge.hello, localHello);
  const outgoing = async () => Promise.all(sent("lingo_didsync_sealed").map(p => legacy.unseal(key, localHello.nonce, p.msg)));
  expect(await outgoing()).toEqual([{ v: 1, type: "lingo_sync_hello" }]);
  expect(getDidSyncState().peerCount).toBe(0);
  let n = 0;
  const request = await legacy.seal(key, challenge.hello.nonce, ++n, { v: 1, type: "lingo_sync_hello" });
  emit(room, request);
  await until(() => expect(getDidSyncState().peerCount).toBe(1));
  await until(() => expect(sent("lingo_didsync_sealed").length).toBe(2));
  const first = (await outgoing()).at(-1)!;
  if (first.type !== "lingo_sync_data") throw new Error("Expected a snapshot");
  expect(first).toMatchObject({ v: 1, seq: 0, last: true });
  const v1 = {
    v: 1, app: "tc-lingo", cards: [], topics: [], attempts: [], passages: [], conversations: [],
    levels: [{ ...level, updatedAt: baseline }], tombstones: [],
  };
  expect(JSON.parse(Buffer.from(first.data, "base64").toString("utf8"))).toEqual(v1);
  const updatedAt = "2025-01-02T00:00:00.000Z";
  const snapshot = {
    ...v1, levels: [{ ...level, samples: 5, updatedAt }],
    tombstones: [{ store: "cards", id: "remote-card", deletedAt: updatedAt }],
  };
  const parts = chunkBase64(utf8ToBase64(JSON.stringify(snapshot)), 128);
  for (const [seq, data] of parts.entries()) {
    emit(room, await legacy.seal(key, challenge.hello.nonce, ++n,
      { v: 1, type: "lingo_sync_data", id: "transfer", seq, data, last: seq === parts.length - 1 }));
  }
  emit(room, await legacy.seal(key, challenge.hello.nonce, ++n, { v: 1, type: "lingo_sync_done", id: first.id }));
  await until(() => expect(getDidSyncState().status).toBe("idle"));
  expect(buildSyncSnapshot()).toEqual(snapshot);
  expect(JSON.parse(localStorage.getItem("tc-lingo:levels-v1")!)).toEqual(snapshot.levels);
  expect((await outgoing()).at(-1)).toEqual({ v: 1, type: "lingo_sync_done", id: "transfer" });
  expect(getDidSyncState().lastSyncedAt).toBeTypeOf("number");
  const before = sent("lingo_didsync_sealed").length;
  emit(room, request); // Delayed replay cannot trigger another send.
  saveJson("cards-v1", []);
  await vi.advanceTimersByTimeAsync(6_999);
  expect(sent("lingo_didsync_sealed").length).toBe(before);
  await vi.advanceTimersByTimeAsync(1);
  await until(() => expect(sent("lingo_didsync_sealed").length).toBe(before + 1));
  syncDidNow();
  await until(() => expect(sent("lingo_didsync_sealed").length).toBe(before + 3));
  expect(packets.filter(p => p.room === room).every(p => p.msg.type === "lingo_didsync_discover" ||
    (p.to === "remote" && p.msg.type.startsWith("lingo_didsync_")))).toBe(true);
  expect(getSyncState().debug.helloReceived).toBe(0);
  saveSettings({ ...loadSettings(), didAutoSync: false });
  expect(getDidSyncState().status).toBe("off");
  expect(leave).toHaveBeenCalledWith(room);
  expect(leave).not.toHaveBeenCalledWith(qr);
  emit(qr, { v: 1, type: "lingo_sync_hello" }, "guest");
  expect(packets.some(p => p.room === qr && p.to === "guest" && p.msg.type === "lingo_sync_data")).toBe(true);
});
