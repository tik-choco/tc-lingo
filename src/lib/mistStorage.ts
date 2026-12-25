import * as mistWasm from '@tik-choco/mistlib'
import { createAppNode } from './network'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

let initPromise: Promise<void> | null = null

async function ensureStorageNodeInit(): Promise<void> {
  if (!initPromise) {
    const node = createAppNode()
    initPromise = node.init().then(() => {
      node.leaveRoom()
    }).catch((err) => {
      initPromise = null
      throw err
    })
  }
  return initPromise
}

/** Stores raw bytes under `name` and returns the resulting content-address (CID). */
export async function storageAdd(name: string, data: Uint8Array): Promise<string> {
  await ensureStorageNodeInit()
  return mistWasm.storage_add(name, data)
}

/** Fetches previously-stored bytes for `cid`. Throws if the data isn't available. */
export async function storageGet(cid: string): Promise<Uint8Array> {
  await ensureStorageNodeInit()
  return mistWasm.storage_get(cid)
}

/** Reads a value of the key-value store. Unlike blocks, it is local to this origin and peers cannot read it. */
export async function storageKvGet(key: string): Promise<Uint8Array | undefined> {
  await ensureStorageNodeInit()
  return mistWasm.storage_kv_get(key)
}

/** Writes a value of the key-value store, which peers cannot read. */
export async function storageKvSet(key: string, data: Uint8Array): Promise<void> {
  await ensureStorageNodeInit()
  return mistWasm.storage_kv_set(key, data)
}

/** Fetches and JSON-parses the bytes stored at `cid`. */
export async function storageGetJson<T>(cid: string): Promise<T> {
  const bytes = await storageGet(cid)
  return JSON.parse(textDecoder.decode(bytes)) as T
}

/** Stores `text` as UTF-8 bytes and returns the resulting CID. */
export async function storageAddText(name: string, text: string): Promise<string> {
  return storageAdd(name, textEncoder.encode(text))
}
