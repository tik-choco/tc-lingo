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
const SHARED_PUBLIC_DID = "tc-shared-did-public-v1";
const MIRROR = "tc-lingo-did-identity-v1";
/** The mirrors of other apps, in the order in which mistseed looks for an existing DID. */
const OTHER_MIRRORS = ["linkai", "storage", "chat", "vrm-viewer", "news", "vrsns2", "town"]
  .map(app => `tc-${app}-did-identity-v1`);
let cached: Promise<DidIdentity> | undefined;
// Restoring a CID wakes other tabs, whose own restores can wake this tab.
// Keep failures across cache invalidations, but retry on the next page load.
const failedDeletions = new Set<string>();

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

/** `raw` is what gets copied: parsing fills in a missing `createdAt` with the current time. */
interface StoredIdentity { identity: DidIdentity; raw: string }

function parse(raw: string | null | undefined): StoredIdentity | undefined {
  const identity = parseStoredDidIdentity(raw);
  return identity && raw ? { identity, raw } : undefined;
}

/** Throws when the store cannot be read or understood, which must not look like an empty store. */
async function readShared(): Promise<StoredIdentity | undefined> {
  const bytes = await withStorageDeadline(storageKvGet(SHARED_IDENTITY_KV));
  if (!bytes) return undefined;
  const record = parse(new TextDecoder().decode(bytes));
  if (!record) throw new Error("The shared identity record is not valid");
  return record;
}

/** The DID in the public record that mistseed's key store keeps for the origin. */
function readPublicDid(): string | undefined {
  try { return JSON.parse(read(SHARED_PUBLIC_DID) ?? "null")?.did; } catch { return undefined; }
}

/** Points the apps at the key-value store, then deletes the blocks an earlier version stored. */
async function retirePointer(pointer: string | null, hasBlocks: boolean): Promise<void> {
  if (pointer === SHARED_IDENTITY_POINTER || read(SHARED_IDENTITY_CID) !== pointer) return;
  if (pointer && hasBlocks && failedDeletions.has(pointer)) return;
  write(SHARED_IDENTITY_CID, SHARED_IDENTITY_POINTER);
  if (!pointer || !hasBlocks || read(SHARED_IDENTITY_CID) !== SHARED_IDENTITY_POINTER) return;
  try { await withStorageDeadline(deleteLocalFile(pointer)); }
  catch {
    failedDeletions.add(pointer);
    // Keep the CID, or nothing would lead to the leftover key. The next start retries.
    if (read(SHARED_IDENTITY_CID) === SHARED_IDENTITY_POINTER) write(SHARED_IDENTITY_CID, pointer);
  }
}

async function resolveIdentity(): Promise<DidIdentity> {
  const pointer = read(SHARED_IDENTITY_CID);
  const mirror = parse(read(MIRROR));
  let shared: StoredIdentity | undefined;
  let old: StoredIdentity | undefined;
  try {
    shared = await readShared();
    if (pointer && pointer !== SHARED_IDENTITY_POINTER) {
      // Earlier versions kept the record in blocks. Read them from this device only.
      const bytes = await withStorageDeadline(readLocalFile(pointer));
      old = bytes && parse(new TextDecoder().decode(bytes));
    }
  } catch {
    // A stored record may exist, so neither write anything nor create another DID.
    const known = shared ?? mirror;
    if (!known) throw new Error("The shared identity could not be read");
    return known.identity;
  }
  // mistseed empties the pointer while it replaces the DID for the whole origin.
  // If it could not store the new record, the entry still holds the replaced key.
  const publicDid = pointer === "" ? readPublicDid() : undefined;
  const others = OTHER_MIRRORS.map(key => parse(read(key)));
  const successor = publicDid && shared && shared.identity.did !== publicDid
    ? [mirror, ...others].find(copy => copy?.identity.did === publicDid) : undefined;
  const replaced = successor && shared?.identity.did;
  const readCurrent = async () => {
    const record = await readShared();
    return record?.identity.did === replaced ? undefined : record;
  };
  if (successor) shared = undefined;
  // A record already in the store wins: an app that cannot read it yet may
  // have minted another DID and put that CID back as the pointer.
  // The DID of another app comes before a new one, which would replace it there.
  let record = shared ?? successor ?? old ?? mirror ?? others.find(copy => copy);
  if (!record) {
    if (pointer) throw new Error("The key of the shared identity is missing");
    const identity = await createDidIdentity();
    record = { identity, raw: JSON.stringify(identity) };
  }
  try {
    if (!shared) {
      // Another app may have stored its record in the meantime.
      if (!await readCurrent()) {
        await withStorageDeadline(storageKvSet(SHARED_IDENTITY_KV, new TextEncoder().encode(record.raw)));
      }
      shared = await readCurrent();
    }
    // Only a copy that can be read back replaces the old record.
    if (shared) {
      record = shared;
      await retirePointer(pointer, !!old);
    }
  } catch { /* The store can be unavailable even when localStorage works. Retried on the next start. */ }
  write(MIRROR, record.raw);
  return record.identity;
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
