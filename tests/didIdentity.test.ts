import { createDidIdentity } from "@tik-choco/mistai/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ensureDidIdentity, invalidateDidIdentity, SHARED_IDENTITY_CID, SHARED_IDENTITY_KV, SHARED_IDENTITY_POINTER,
} from "../src/lib/did/identity";

const mist = vi.hoisted(() => ({
  storage_add: vi.fn(), storage_get: vi.fn(), storage_kv_get: vi.fn(), storage_kv_set: vi.fn(),
}));
vi.mock("@tik-choco/mistlib", () => mist);
vi.mock("../src/lib/network", () => ({ createAppNode: () => ({ init: async () => {}, leaveRoom() {} }) }));

const MIRROR = "tc-lingo-did-identity-v1";
const manifest = `bafyrei${"b".repeat(52)}`;
const chunk = `bafkrei${"a".repeat(52)}`;
const kv = new Map<string, Uint8Array>();
const files = new Map<string, Uint8Array>();
const removeEntry = vi.fn();
const listDatabases = vi.fn();
const getFileHandle = vi.fn();
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const stored = () => JSON.parse(new TextDecoder().decode(kv.get(SHARED_IDENTITY_KV)));
const pointer = () => localStorage.getItem(SHARED_IDENTITY_CID);

function resolve() {
  invalidateDidIdentity();
  return ensureDidIdentity();
}

/** Stores `value` as an earlier version did: a manifest and its only chunk. */
function storeBlocks(value: unknown) {
  files.set(chunk, encode(value));
  files.set(manifest, new Uint8Array([0xa3, ...new TextEncoder().encode(`dnameitc-sharedfchunks;${chunk}`)]));
  localStorage.setItem(SHARED_IDENTITY_CID, manifest);
}

beforeEach(() => {
  kv.clear();
  files.clear();
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() { return values.size; },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
  getFileHandle.mockImplementation(async (name: string) => {
    const content = files.get(name);
    if (!content) throw new DOMException("missing", "NotFoundError");
    return { getFile: async () => new File([content.slice()], name, { lastModified: 0 }) };
  });
  removeEntry.mockImplementation(async (name: string) => { files.delete(name); });
  const blocks = { keys: async function* () { yield* [...files.keys()]; }, getFileHandle, removeEntry };
  const meta = { keys: async function* () {} };
  const root = { getDirectoryHandle: async (name: string) => name === "mistlib-meta" ? meta : blocks };
  listDatabases.mockResolvedValue([]);
  vi.stubGlobal("indexedDB", { databases: listDatabases });
  let queue: Promise<unknown> = Promise.resolve();
  const request = (_: string, run: () => Promise<unknown>) => (queue = queue.then(run, run));
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root }, locks: { request } });
  mist.storage_kv_get.mockImplementation(async (key: string) => kv.get(key));
  mist.storage_kv_set.mockImplementation(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); });
});
afterEach(() => {
  // The key must never reach the storage that peers can read or be asked for.
  expect(mist.storage_add).not.toHaveBeenCalled();
  expect(mist.storage_get).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps a new identity in the key-value store", async () => {
  const pending = ensureDidIdentity();
  expect(ensureDidIdentity()).toBe(pending);
  const identity = await pending;
  expect(stored()).toEqual(identity);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  localStorage.removeItem(MIRROR);
  expect(await resolve()).toEqual(identity);
});

it("creates only one identity when resolutions overlap", async () => {
  const [first, second] = await Promise.all([resolve(), resolve()]);
  expect(second).toEqual(first);
  expect(stored()).toEqual(first);
  expect(mist.storage_kv_set).toHaveBeenCalledOnce();
});

it("moves an old record under the same DID and deletes its blocks", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  localStorage.setItem(MIRROR, JSON.stringify(await createDidIdentity()));
  expect(await resolve()).toEqual(old);
  expect(stored()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(0);
  expect(await resolve()).toEqual(old);
});

it.each(["cannot be written", "cannot be read back"])("keeps the old record when the copy %s", async reason => {
  const old = await createDidIdentity();
  storeBlocks(old);
  if (reason === "cannot be written") mist.storage_kv_set.mockRejectedValue(new Error("quota"));
  else mist.storage_kv_set.mockResolvedValue(undefined);
  expect(await resolve()).toEqual(old);
  expect(pointer()).toBe(manifest);
  expect(files.size).toBe(2);
});

it("keeps the blocks that a user's file shares, but moves the record", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  files.set(`bafyrei${"c".repeat(52)}`, new Uint8Array([0xa3, ...new TextEncoder().encode(`dnamenmy-backup.jsonfchunks;${chunk}`)]));
  expect(await resolve()).toEqual(old);
  expect(stored()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(3);
});

it("does not take a slow check of the blocks for a failed one", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  let finish!: (databases: []) => void;
  listDatabases.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  const pending = resolve();
  await vi.waitFor(() => expect(listDatabases).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await pending).toEqual(old);
  expect(pointer()).toBe(manifest);
  expect(files.size).toBe(2);
  vi.useRealTimers();
  finish([]);
  await vi.waitFor(() => expect(files.size).toBe(0));
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

async function openTab() {
  vi.resetModules();
  return import("../src/lib/did/identity");
}

it("stops cross-tab retries after deletion failures and cleans up on restart", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  const busy = new DOMException("busy", "NoModificationAllowedError");
  removeEntry.mockRejectedValue(busy);
  const tabs = [await openTab(), await openTab()];
  // Deliver each pointer change to the other tab after the lock is released.
  // Bound the queue processing so a notification loop fails instead of hanging.
  const pending = [0, 1];
  let active = 0;
  const setItem = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === SHARED_IDENTITY_CID && pointer() !== value) pending.push(1 - active);
    setItem(key, value);
  });
  for (let i = 0; pending.length && i < 10; i++) {
    active = pending.shift()!;
    const tab = tabs[active];
    tab.invalidateDidIdentity();
    expect((await tab.ensureDidIdentity()).did).toBe(old.did);
  }
  expect(pending).toHaveLength(0);
  expect(removeEntry).toHaveBeenCalledTimes(2);
  expect(pointer()).toBe(manifest);
  expect(files.size).toBe(2);
  expect(stored().did).toBe(old.did);

  removeEntry.mockImplementation(async (name: string) => { files.delete(name); });
  const restarted = await openTab();
  expect((await restarted.ensureDidIdentity()).did).toBe(old.did);
  expect(mist.storage_kv_set).toHaveBeenCalledOnce();
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(0);
});

it("never replaces a stored key with a record an older app shared as blocks", async () => {
  const shared = await resolve();
  storeBlocks(await createDidIdentity());
  expect(await resolve()).toEqual(shared);
  expect(stored()).toEqual(shared);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(0);
});

it("adopts a key that another app stored in the meantime", async () => {
  const other = await createDidIdentity();
  mist.storage_kv_get.mockImplementationOnce(async () => {
    kv.set(SHARED_IDENTITY_KV, encode(other));
    return undefined;
  });
  expect(await resolve()).toEqual(other);
  expect(stored()).toEqual(other);
});

it("does not treat a failed read of the store as empty", async () => {
  const shared = await resolve();
  const local = await createDidIdentity();
  localStorage.setItem(MIRROR, JSON.stringify(local));
  mist.storage_kv_get.mockRejectedValueOnce(new Error("busy"));
  expect(await resolve()).toEqual(local);
  expect(stored()).toEqual(shared);
  expect(await resolve()).toEqual(shared);
});

it("uses the mirror when the old blocks are gone", async () => {
  const old = await createDidIdentity();
  localStorage.setItem(SHARED_IDENTITY_CID, manifest);
  localStorage.setItem(MIRROR, JSON.stringify(old));
  expect(await resolve()).toEqual(old);
  expect(stored()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("stores nothing while the old blocks cannot be read", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  getFileHandle.mockRejectedValueOnce(new DOMException("busy", "NotReadableError"));
  await expect(resolve()).rejects.toThrow();
  expect(kv.size).toBe(0);
  expect(localStorage.getItem(MIRROR)).toBeNull();
  expect(pointer()).toBe(manifest);
  expect(await resolve()).toEqual(old);
});

it("leaves blocks that are not an identity alone", async () => {
  const shared = await resolve();
  storeBlocks({ name: "a profile" });
  expect(await resolve()).toEqual(shared);
  expect(files.size).toBe(2);
});

it.each(["fails", "returns a damaged record"])("creates no DID when the read of the store %s", async reason => {
  const damaged = encode({ did: "damaged" });
  if (reason === "fails") mist.storage_kv_get.mockRejectedValue(new Error("busy"));
  else kv.set(SHARED_IDENTITY_KV, damaged);
  await expect(resolve()).rejects.toThrow();
  expect(mist.storage_kv_set).not.toHaveBeenCalled();
  expect(localStorage.getItem(MIRROR)).toBeNull();
  expect(pointer()).toBeNull();
});

it.each([manifest, SHARED_IDENTITY_POINTER])("creates no DID when the record of %s is gone", async value => {
  localStorage.setItem(SHARED_IDENTITY_CID, value);
  await expect(resolve()).rejects.toThrow();
  expect(kv.size).toBe(0);
  expect(pointer()).toBe(value);
});

it.each([null, manifest])("takes over the DID of another app when the pointer is %s", async value => {
  const other = await createDidIdentity();
  if (value) localStorage.setItem(SHARED_IDENTITY_CID, value);
  localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(other));
  expect(await resolve()).toEqual(other);
  expect(stored()).toEqual(other);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("does not invent a creation date while moving a record", async () => {
  const { createdAt: _, ...undated } = await createDidIdentity();
  storeBlocks(undated);
  expect((await resolve()).did).toBe(undated.did);
  expect(stored()).toEqual(undated);
  expect(JSON.parse(localStorage.getItem(MIRROR)!)).toEqual(undated);
});

/** What mistseed leaves behind before it stores the record of a new DID. */
async function replaceDid(mirror = MIRROR) {
  const before = await resolve();
  const after = await createDidIdentity();
  localStorage.removeItem(MIRROR);
  localStorage.setItem(mirror, JSON.stringify(after));
  localStorage.setItem(SHARED_IDENTITY_CID, "");
  return { before, after };
}

it.each([MIRROR, "tc-chat-did-identity-v1"])("follows a replaced DID in %s and removes the old key", async mirror => {
  const { after } = await replaceDid(mirror);
  localStorage.setItem("tc-shared-did-public-v1", JSON.stringify({ did: after.did }));
  mist.storage_kv_set.mockRejectedValueOnce(new Error("quota"));
  expect(await resolve()).toEqual(after);
  expect(pointer()).toBe("");
  expect(await resolve()).toEqual(after);
  expect(stored()).toEqual(after);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("keeps the stored DID when nothing confirms that the mirror replaced it", async () => {
  const { before } = await replaceDid();
  expect(await resolve()).toEqual(before);
  expect(stored()).toEqual(before);
});
