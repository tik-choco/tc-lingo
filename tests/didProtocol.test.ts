import { beforeAll, expect, it, vi } from "vitest";
import { createDidIdentity, signDelegation } from "@tik-choco/mistai/identity";
import type { DidIdentity, DelegationV1 } from "@tik-choco/mistai/identity";
import dummyV1 from "./fixtures/dummy-did-sync-v1.json";
import { decodeDidMessage, deriveSessionKey, didRoomId, newChallenge, seal, signAuth, unseal, verifyAuth } from "../src/lib/sync/didProtocol";
import type { Auth } from "../src/lib/sync/didProtocol";
import { parseHash } from "../src/lib/hashRoute";

let root: DidIdentity, leaf: DidIdentity, other: DidIdentity;
let delegation: DelegationV1, proof: Auth;
let a: Awaited<ReturnType<typeof newChallenge>>, b: typeof a;
beforeAll(async () => {
  [root, leaf, other] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
  delegation = await signDelegation(root, leaf.did);
  [a, b] = await Promise.all([newChallenge(leaf.did), newChallenge(other.did)]);
  proof = await signAuth(leaf, delegation, a.hello, b.hello);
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
  const sender = await deriveSessionKey(a.privateKey, a.hello, b.hello);
  const receiver = await deriveSessionKey(b.privateKey, b.hello, a.hello);
  const message = { v: 1, type: "lingo_sync_hello" } as const;
  const wire = await seal(sender, a.hello.nonce, 1, message);
  expect(await unseal(receiver, a.hello.nonce, wire)).toEqual(message);
  await expect(unseal(receiver, b.hello.nonce, wire)).rejects.toThrow();
  await expect(unseal(receiver, a.hello.nonce, { ...wire, n: 2 })).rejects.toThrow();
});

it("rejects a foreign root, counterfeit root delegation and bad leaf signature", async () => {
  expect(await verifyAuth(proof, b.hello, a.hello, other.did)).toBe(false);
  const forged = await signAuth(leaf, { ...delegation, sig: proof.sig }, a.hello, b.hello);
  expect(await verifyAuth(forged, b.hello, a.hello, root.did)).toBe(false);
  expect(await verifyAuth({ ...proof, sig: delegation.sig }, b.hello, a.hello, root.did)).toBe(false);
});

it("rejects replay across challenges and substitution of either endpoint", async () => {
  const fresh = await newChallenge(other.did);
  expect(await verifyAuth(proof, fresh.hello, a.hello, root.did)).toBe(false);
  for (const changed of [{ nonce: fresh.hello.nonce }, { ephPub: fresh.hello.ephPub }, { leaf: root.did }]) {
    expect(await verifyAuth(proof, { ...b.hello, ...changed }, a.hello, root.did)).toBe(false);
    expect(await verifyAuth(proof, b.hello, { ...a.hello, ...changed }, root.did)).toBe(false);
  }
  const expired = await signDelegation(root, leaf.did, { now: Date.now() - 10_000, ttlMs: 5_000 });
  expect(await verifyAuth(await signAuth(leaf, expired, a.hello, b.hello), b.hello, a.hello, root.did)).toBe(false);
});

// Frozen v1 frames from disposable dummy identities. Only public handshake
// material is retained. These are format checks, not a hybrid connection test.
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
