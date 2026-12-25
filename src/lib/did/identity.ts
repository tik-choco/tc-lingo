import { createDidIdentity, parseStoredDidIdentity } from "@tik-choco/mistai/identity";
import type { DidIdentity } from "@tik-choco/mistai/identity";
import { storageKvGet, storageKvSet } from "../mistStorage";
import { deleteLocalFile, readLocalFile } from "./localBlocks";

// The record contains the private key, so it lives in mistlib's key-value
// store, which peers cannot read. Never pass it to storage_add, and never look
// up its CID with storage_get: that tells every connected peer the CID.
// Every tc-* app on this origin shares these keys.
export const SHARED_IDENTITY_CID = "tc-shared-did-identity-cid-v1";
export const SHARED_IDENTITY_KV = "tc-shared-did-identity-v1";
export const SHARED_IDENTITY_POINTER = `kv:${SHARED_IDENTITY_KV}`;
const MIRROR = "tc-lingo-did-identity-v1";
let cached: Promise<DidIdentity> | undefined;

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Use the in-memory identity. */ }
}

async function withStorageDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(reject, 5_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function parse(bytes: Uint8Array | null | undefined): DidIdentity | undefined {
  return bytes ? parseStoredDidIdentity(new TextDecoder().decode(bytes)) : undefined;
}

/** Throws when the store cannot be read, which must not look like an empty store. */
async function readShared(): Promise<DidIdentity | undefined> {
  return parse(await withStorageDeadline(storageKvGet(SHARED_IDENTITY_KV)));
}

/** Points the apps at the key-value store, then deletes the blocks an earlier version stored. */
async function retirePointer(pointer: string | null, hasBlocks: boolean): Promise<void> {
  if (pointer === SHARED_IDENTITY_POINTER || read(SHARED_IDENTITY_CID) !== pointer) return;
  write(SHARED_IDENTITY_CID, SHARED_IDENTITY_POINTER);
  if (!pointer || !hasBlocks || read(SHARED_IDENTITY_CID) !== SHARED_IDENTITY_POINTER) return;
  try { await withStorageDeadline(deleteLocalFile(pointer)); }
  catch {
    // Keep the CID, or nothing would lead to the leftover key. The next start retries.
    if (read(SHARED_IDENTITY_CID) === SHARED_IDENTITY_POINTER) write(SHARED_IDENTITY_CID, pointer);
  }
}

async function resolveIdentity(): Promise<DidIdentity> {
  const pointer = read(SHARED_IDENTITY_CID);
  let shared: DidIdentity | undefined;
  let old: DidIdentity | undefined;
  let readable = true;
  try { shared = await readShared(); } catch { readable = false; }
  if (pointer && pointer !== SHARED_IDENTITY_POINTER) {
    // Earlier versions kept the record in blocks. Read them from this device only.
    try { old = parse(await withStorageDeadline(readLocalFile(pointer))); } catch { readable = false; }
  }
  // A record already in the store wins: an app that cannot read it yet may
  // have minted another DID and put that CID back as the pointer.
  let identity = shared ?? old ?? parseStoredDidIdentity(read(MIRROR)) ?? await createDidIdentity();
  // Overwrite nothing when any stored record may exist but could not be read.
  if (readable) {
    try {
      if (!shared) {
        // Another app may have stored its record in the meantime.
        if (!await readShared()) {
          await withStorageDeadline(storageKvSet(SHARED_IDENTITY_KV, new TextEncoder().encode(JSON.stringify(identity))));
        }
        shared = await readShared();
      }
      // Only a copy that can be read back replaces the old record.
      if (shared) {
        identity = shared;
        await retirePointer(pointer, !!old);
      }
    } catch { /* The store can be unavailable even when localStorage works. Retried on the next start. */ }
  }
  write(MIRROR, JSON.stringify(identity));
  return identity;
}

/** One resolution at a time across tabs, or two could each store a new identity. */
function resolveExclusively(): Promise<DidIdentity> {
  // Missing outside secure contexts, where mistlib has no persistent storage either.
  const locks: LockManager | undefined = navigator.locks;
  return locks ? locks.request(SHARED_IDENTITY_KV, resolveIdentity) : resolveIdentity();
}

export function invalidateDidIdentity(): void {
  cached = undefined;
}

export function ensureDidIdentity(): Promise<DidIdentity> {
  if (!cached) {
    const pending = resolveExclusively();
    cached = pending;
    void pending.catch(() => { if (cached === pending) cached = undefined; });
  }
  return cached;
}
