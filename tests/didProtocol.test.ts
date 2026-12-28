import { beforeAll, expect, it, vi } from "vitest";
import { createDidIdentity, signDelegation } from "@tik-choco/mistai/identity";
import type { DidIdentity, DelegationV1 } from "@tik-choco/mistai/identity";
import dummyV1 from "./fixtures/dummy-did-sync-v1.json";
import { decodeDidMessage, deriveSessionKey, encapsulate, didRoomId, newChallenge, seal, signAuth, unseal, verifyAuth } from "../src/lib/sync/didProtocol";
import type { Auth, Encapsulated } from "../src/lib/sync/didProtocol";
import * as legacy from "./fixtures/did-sync-p256/didProtocol";
import { parseHash } from "../src/lib/hashRoute";

let root: DidIdentity, leaf: DidIdentity, other: DidIdentity;
let delegation: DelegationV1, proof: Auth;
let toB: Encapsulated, toA: Encapsulated;
let a: Awaited<ReturnType<typeof newChallenge>>, b: typeof a;
// Key derivation wipes the secret it is given.
const copy = (sent: Encapsulated) => ({ ...sent, secret: sent.secret.slice() });
beforeAll(async () => {
  [root, leaf, other] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
  delegation = await signDelegation(root, leaf.did);
  [a, b] = await Promise.all([newChallenge(leaf.did), newChallenge(other.did)]);
  toB = encapsulate(b.hello)!;
  toA = encapsulate(a.hello)!;
  proof = await signAuth(leaf, delegation, a.hello, b.hello, toB.ciphertext);
});

it("derives the root room from the specified UTF-8 SHA-256 prefix and reserves it from QR invitations", async () => {
  const room = await didRoomId("did:key:example");
  expect(room).toBe("lingo-did-sync-89a5e7a29ad8593a7f990546c56e73ad");
  expect(await didRoomId("did:key:example")).toBe(room);
  expect(await didRoomId(root.did)).not.toBe(await didRoomId(other.did));
  expect(parseHash("#/sync/" + room).syncRoomId).toBeUndefined();
  expect(parseHash("#/sync/lingo-sync-123").syncRoomId).toBe("lingo-sync-123");
});

it("verifies the leaf and its root and derives a key that both sides can use", async () => {
  expect(await verifyAuth(proof, b.hello, a.hello, root.did)).toBe(true);
  const sender = await deriveSessionKey(a.privateKey, a.hello, b.hello,
    { kemSecret: a.kemSecret, sent: copy(toB), received: toA.ciphertext });
  const receiver = await deriveSessionKey(b.privateKey, b.hello, a.hello,
    { kemSecret: b.kemSecret, sent: copy(toA), received: toB.ciphertext });
  const message = { v: 1, type: "lingo_sync_hello" } as const;
  const wire = await seal(sender, a.hello.nonce, 1, message);
  expect(await unseal(receiver, a.hello.nonce, wire)).toEqual(message);
  await expect(unseal(receiver, b.hello.nonce, wire)).rejects.toThrow();
  await expect(unseal(receiver, a.hello.nonce, { ...wire, n: 2 })).rejects.toThrow();
});

it("rejects a foreign root, counterfeit root delegation and bad leaf signature", async () => {
  expect(await verifyAuth(proof, b.hello, a.hello, other.did)).toBe(false);
  const forged = await signAuth(leaf, { ...delegation, sig: proof.sig }, a.hello, b.hello, toB.ciphertext);
  expect(await verifyAuth(forged, b.hello, a.hello, root.did)).toBe(false);
  expect(await verifyAuth({ ...proof, sig: delegation.sig }, b.hello, a.hello, root.did)).toBe(false);
});

it("rejects replay across challenges and substitution of either endpoint", async () => {
  const fresh = await newChallenge(other.did);
  expect(await verifyAuth(proof, fresh.hello, a.hello, root.did)).toBe(false);
  for (const changed of [{ nonce: fresh.hello.nonce }, { ephPub: fresh.hello.ephPub }, { leaf: root.did },
    { kex: fresh.hello.kex }]) {
    expect(await verifyAuth(proof, { ...b.hello, ...changed }, a.hello, root.did)).toBe(false);
    expect(await verifyAuth(proof, b.hello, { ...a.hello, ...changed }, root.did)).toBe(false);
  }
  const expired = await signDelegation(root, leaf.did, { now: Date.now() - 10_000, ttlMs: 5_000 });
  expect(await verifyAuth(await signAuth(leaf, expired, a.hello, b.hello, toB.ciphertext), b.hello, a.hello, root.did)).toBe(false);
});

// Frozen v1 frames from disposable dummy identities. Only public handshake
// material is retained. These are format checks; didHybrid.test.ts
// connects to the old implementation.
it("accepts the original v1 hello and signed auth transcript during the delegation lifetime", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2025-01-02T00:00:00Z"));
    const local = decodeDidMessage(JSON.stringify(dummyV1.local));
    const remote = decodeDidMessage(JSON.stringify(dummyV1.remote));
    const auth = decodeDidMessage(JSON.stringify(dummyV1.auth));
    if (local?.type !== "lingo_didsync_hello" || remote?.type !== "lingo_didsync_hello" ||
        auth?.type !== "lingo_didsync_auth") throw new Error("Could not decode v1 handshake");
    expect(await verifyAuth(auth, local, remote, dummyV1.auth.delegation.root)).toBe(true);
    vi.setSystemTime(new Date(dummyV1.auth.delegation.exp));
    expect(await verifyAuth(auth, local, remote, dummyV1.auth.delegation.root)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("opens a fixed v1 encrypted request with the original nonce and counter encoding", async () => {
  // The fixture uses an independent all-zero dummy AES key, not a session secret.
  const key = await crypto.subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, ["decrypt"]);
  const frame = decodeDidMessage(new TextEncoder().encode(JSON.stringify(dummyV1.sealed)));
  if (frame?.type !== "lingo_didsync_sealed") throw new Error("Could not decode v1 envelope");
  expect(await unseal(key, dummyV1.remote.nonce, frame)).toEqual({ v: 1, type: "lingo_sync_hello" });
});

it("needs both the P-256 and the ML-KEM secrets to derive the session key", async () => {
  const kem = () => ({ kemSecret: a.kemSecret, sent: copy(toB), received: toA.ciphertext });
  const fresh = await newChallenge(leaf.did);
  const sealed = await seal(await deriveSessionKey(b.privateKey, b.hello, a.hello,
    { kemSecret: b.kemSecret, sent: copy(toA), received: toB.ciphertext }), b.hello.nonce, 1, { v: 1, type: "lingo_sync_hello" });
  const opens = async (key: Promise<CryptoKey>) => unseal(await key, b.hello.nonce, sealed);
  expect(await opens(deriveSessionKey(a.privateKey, a.hello, b.hello, kem()))).toEqual({ v: 1, type: "lingo_sync_hello" });
  await expect(opens(deriveSessionKey(fresh.privateKey, a.hello, b.hello, kem()))).rejects.toThrow();
  await expect(opens(deriveSessionKey(a.privateKey, a.hello, b.hello, { ...kem(), kemSecret: fresh.kemSecret }))).rejects.toThrow();
  await expect(opens(deriveSessionKey(a.privateKey, a.hello, b.hello,
    { ...kem(), sent: { ...toB, secret: new Uint8Array(32) } }))).rejects.toThrow();
  await expect(opens(legacy.deriveSessionKey(a.privateKey, a.hello, b.hello))).rejects.toThrow();
  // The public transcript is bound too, even with the right secrets.
  await expect(opens(deriveSessionKey(a.privateKey, { ...a.hello, kex: fresh.hello.kex }, b.hello, kem()))).rejects.toThrow();
  await expect(deriveSessionKey(a.privateKey, a.hello, b.hello)).rejects.toThrow("mismatch");
});

it("signs the method, both ML-KEM keys and the ciphertext, and never accepts a P-256 auth for a hybrid hello", async () => {
  const swapped = { ...proof.kex!, kemCiphertext: encapsulate(b.hello)!.ciphertext };
  expect(await verifyAuth({ ...proof, kex: swapped }, b.hello, a.hello, root.did)).toBe(false);
  const { kex: _, ...stripped } = proof;
  expect(await verifyAuth(stripped, b.hello, a.hello, root.did)).toBe(false);
  const old = await legacy.signAuth(leaf, delegation, a.hello, b.hello);
  expect(await verifyAuth(old, b.hello, a.hello, root.did)).toBe(false);
  const { kex: __, ...oldHello } = a.hello;
  expect(await verifyAuth(proof, b.hello, oldHello, root.did)).toBe(false);
});

it("drops unknown and damaged key exchange fields instead of reading them as P-256 only", () => {
  const decode = (msg: object) => decodeDidMessage(JSON.stringify(msg));
  expect(decode(a.hello)).toEqual(a.hello);
  expect(decode(proof)).toEqual(proof);
  for (const kex of [null, {}, "x", { ...a.hello.kex, suite: "other/v2" }, { ...a.hello.kex, kemPublic: "AA" }]) {
    expect(decode({ ...a.hello, kex })).toBeNull();
  }
  for (const kex of [null, { ...proof.kex, suite: "other/v2" }, { ...proof.kex, kemCiphertext: "AA" }]) {
    expect(decode({ ...proof, kex })).toBeNull();
  }
});
