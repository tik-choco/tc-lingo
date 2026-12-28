import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { base64ToBytes, bytesToBase64 } from "@tik-choco/mistai";
import {
  isEd25519DidKey, parseDelegation, signStringWithDidIdentity, stableStringify, verifyDelegation, verifyStringWithDid,
} from "@tik-choco/mistai/identity";
import type { DelegationV1, DidIdentity } from "@tik-choco/mistai/identity";
import { decodeSync, DID_ROOM_PREFIX, encodeSync } from "./protocol";
import type { SyncMessage } from "./protocol";

const DOMAIN = "tc-lingo/did-sync/v1";
const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const MAX_FRAME = 16 * 1024;
/**
 * Names the method and its version: P-256 ECDH and ML-KEM-768 combined with
 * HKDF-SHA-256. Any change to the inputs, their order or the algorithms needs
 * a new name. See docs/did-sync-key-exchange.md.
 */
export const HYBRID_SUITE = "tc-lingo/did-sync/p256-mlkem768/v1";
const KEM_PUBLIC_CHARS = 1579; // 1,184 bytes
const KEM_CIPHERTEXT_CHARS = 1451; // 1,088 bytes

export interface Hello {
  v: 1;
  type: "lingo_didsync_hello";
  leaf: string;
  nonce: string;
  ephPub: string;
  /** Absent from P-256-only clients, which ignore it when they receive it. */
  kex?: { suite: typeof HYBRID_SUITE; kemPublic: string };
}
export interface Auth {
  v: 1;
  type: "lingo_didsync_auth";
  leaf: string;
  delegation: DelegationV1;
  peerNonce: string;
  ephPub: string;
  ownNonce: string;
  sig: string;
  /** Present exactly when the recipient's hello offered `kex`. */
  kex?: { suite: typeof HYBRID_SUITE; kemCiphertext: string };
}
export interface Sealed {
  v: 1;
  type: "lingo_didsync_sealed";
  n: number;
  iv: string;
  data: string;
}
export interface Discover {
  v: 1;
  type: "lingo_didsync_discover";
  reply: boolean;
}
export type DidMessage = Discover | Hello | Auth | Sealed;

function url64(bytes: Uint8Array) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unurl(value: string) {
  return base64ToBytes(value.replace(/-/g, "+").replace(/_/g, "/"));
}
function fixedUrl(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[A-Za-z0-9_-]+$/.test(value);
}

export function decodeDidMessage(payload: unknown): DidMessage | null {
  if (payload instanceof ArrayBuffer) payload = new Uint8Array(payload);
  else if (ArrayBuffer.isView(payload)) payload = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  else if (Array.isArray(payload) && payload.length <= MAX_FRAME) payload = Uint8Array.from(payload);
  if (typeof payload !== "string" && !(payload instanceof Uint8Array)) return null;
  if (payload.length > MAX_FRAME) return null;
  try {
    const m = JSON.parse(typeof payload === "string" ? payload : decoder.decode(payload));
    if (m?.v !== 1) return null;
    if (m.type === "lingo_didsync_discover") return typeof m.reply === "boolean" ? { v: 1, type: m.type, reply: m.reply } : null;
    if (m.type === "lingo_didsync_sealed") {
      return Number.isSafeInteger(m.n) && m.n > 0 && fixedUrl(m.iv, 16) && typeof m.data === "string" ? m : null;
    }
    if (typeof m.leaf !== "string" || m.leaf.length > 96 || !isEd25519DidKey(m.leaf) || !fixedUrl(m.ephPub, 87)) return null;
    // An unknown or damaged method is an error, never a request for P-256 only.
    const hybrid = m.kex !== undefined;
    if (hybrid && m.kex?.suite !== HYBRID_SUITE) return null;
    if (m.type === "lingo_didsync_hello" && fixedUrl(m.nonce, 22)) {
      if (hybrid && !fixedUrl(m.kex.kemPublic, KEM_PUBLIC_CHARS)) return null;
      return { v: 1, type: m.type, leaf: m.leaf, nonce: m.nonce, ephPub: m.ephPub,
        ...(hybrid && { kex: { suite: HYBRID_SUITE, kemPublic: m.kex.kemPublic } }) };
    }
    if (m.type === "lingo_didsync_auth" && fixedUrl(m.peerNonce, 22) && fixedUrl(m.ownNonce, 22) && fixedUrl(m.sig, 86)) {
      if (hybrid && !fixedUrl(m.kex.kemCiphertext, KEM_CIPHERTEXT_CHARS)) return null;
      const delegation = parseDelegation(JSON.stringify(m.delegation));
      if (delegation) return { v: 1, type: m.type, leaf: m.leaf, ephPub: m.ephPub,
        ownNonce: m.ownNonce, peerNonce: m.peerNonce, sig: m.sig, delegation,
        ...(hybrid && { kex: { suite: HYBRID_SUITE, kemCiphertext: m.kex.kemCiphertext } }) };
    }
  } catch { /* Foreign or malformed traffic. */ }
  return null;
}

export async function didRoomId(rootDid: string) {
  const hash = await crypto.subtle.digest("SHA-256", utf8.encode(DOMAIN + "|" + rootDid));
  return DID_ROOM_PREFIX + Array.from(new Uint8Array(hash, 0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Hybrid clients derive their nonce from the fresh ECDH key. The P-256-only
 * signature also covers both values, so removing `kex` in transit is detectable
 * on first contact. P-256-only clients send random nonces, which never match. */
async function hybridNonce(ephPub: string) {
  const hash = await crypto.subtle.digest("SHA-256", utf8.encode(HYBRID_SUITE + "|nonce|" + ephPub));
  return url64(new Uint8Array(hash, 0, 16));
}

/** False when `kex` was removed from, or added to, the hello its sender made. */
export async function isConsistentHello(hello: Hello) {
  return (hello.nonce === await hybridNonce(hello.ephPub)) === !!hello.kex;
}

export async function newChallenge(leaf: string) {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const ephPub = url64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const kem = ml_kem768.keygen();
  const hello: Hello = { v: 1, type: "lingo_didsync_hello", leaf, nonce: await hybridNonce(ephPub), ephPub,
    kex: { suite: HYBRID_SUITE, kemPublic: url64(kem.publicKey) } };
  return { hello, privateKey: pair.privateKey, kemSecret: kem.secretKey };
}

export interface Encapsulated { ciphertext: string; secret: Uint8Array }
/** Undefined for a P-256-only peer. Throws when the peer's key is invalid. */
export function encapsulate(peer: Hello): Encapsulated | undefined {
  if (!peer.kex) return undefined;
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unurl(peer.kex.kemPublic));
  return { ciphertext: url64(cipherText), secret: sharedSecret };
}

/** The peer's hello decides the method. Without `kex` this is the exact
 * transcript that P-256-only clients sign and verify. */
function transcript(sender: Hello, recipient: Hello, delegation: DelegationV1, kemCiphertext?: string) {
  const fields = ({ leaf, nonce, ephPub, kex }: Hello) =>
    ({ leaf, nonce, ephPub, ...(kemCiphertext && { kemPublic: kex?.kemPublic }) });
  return stableStringify({
    domain: kemCiphertext ? HYBRID_SUITE + "/auth" : "tc-lingo/did-sync/auth/v1",
    sender: fields(sender), recipient: fields(recipient), delegation, ...(kemCiphertext && { kemCiphertext }),
  });
}

export async function signAuth(identity: DidIdentity, delegation: DelegationV1, own: Hello, peer: Hello,
  kemCiphertext?: string): Promise<Auth> {
  if (!!peer.kex !== !!kemCiphertext) throw new Error("Key exchange method mismatch");
  const sig = await signStringWithDidIdentity(identity, transcript(own, peer, delegation, kemCiphertext));
  return { v: 1, type: "lingo_didsync_auth", leaf: own.leaf, delegation, peerNonce: peer.nonce,
    ephPub: own.ephPub, ownNonce: own.nonce, sig, ...(kemCiphertext && { kex: { suite: HYBRID_SUITE, kemCiphertext } }) };
}

export async function verifyAuth(auth: Auth, own: Hello, peer: Hello, root: string): Promise<boolean> {
  if (own.nonce === peer.nonce || own.ephPub === peer.ephPub || auth.peerNonce !== own.nonce ||
      auth.ownNonce !== peer.nonce || auth.leaf !== peer.leaf || auth.ephPub !== peer.ephPub ||
      !!auth.kex !== !!peer.kex || auth.delegation.root !== root || Date.parse(auth.delegation.exp) <= Date.now()) return false;
  try {
    return await verifyDelegation(auth.delegation, { leaf: peer.leaf }) &&
      await verifyStringWithDid(peer.leaf, transcript(peer, own, auth.delegation, auth.kex?.kemCiphertext), auth.sig);
  } catch { return false; }
}

/** Our decapsulation key, what we encapsulated to the peer, and its ciphertext for us. */
export interface KemExchange { kemSecret: Uint8Array; sent: Encapsulated; received: string }

/** With a hybrid peer, the P-256 secret and both ML-KEM secrets enter the key
 * derivation, so the session key stays secret while either method holds. */
export async function deriveSessionKey(privateKey: CryptoKey, own: Hello, peer: Hello, kem?: KemExchange) {
  if (!!peer.kex !== !!kem) throw new Error("Key exchange method mismatch");
  const pub = await crypto.subtle.importKey("raw", unurl(peer.ephPub), { name: "ECDH", namedCurve: "P-256" }, false, []);
  let secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, privateKey, 256));
  let info = DOMAIN;
  if (kem) {
    // Both devices list the endpoints in nonce order, each with what it sent.
    const ends = [
      { hello: own, kemCiphertext: kem.sent.ciphertext, secret: kem.sent.secret },
      { hello: peer, kemCiphertext: kem.received, secret: ml_kem768.decapsulate(unurl(kem.received), kem.kemSecret) },
    ].sort((a, b) => a.hello.nonce < b.hello.nonce ? -1 : 1);
    const bound = stableStringify(ends.map(({ hello: { leaf, nonce, ephPub, kex }, kemCiphertext }) =>
      ({ leaf, nonce, ephPub, kemPublic: kex?.kemPublic, kemCiphertext })));
    info = HYBRID_SUITE + "|" + url64(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(bound))));
    const combined = new Uint8Array(96);
    [secret, ...ends.map(end => end.secret)].forEach((part, i) => { combined.set(part, i * 32); part.fill(0); });
    secret = combined;
  }
  const hkdf = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  secret.fill(0);
  const salt = new Uint8Array(32);
  [own.nonce, peer.nonce].sort().forEach((nonce, i) => salt.set(unurl(nonce), i * 16));
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: utf8.encode(info) },
    hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// Direction and counter are authenticated to reject reflections and replays
// even when the same leaf is installed on both devices.
function aad(senderNonce: string, n: number) {
  return utf8.encode([DOMAIN, senderNonce, n].join("|"));
}

export async function seal(key: CryptoKey, senderNonce: string, n: number, message: SyncMessage): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(senderNonce, n) },
    key, new Uint8Array(encodeSync(message)));
  return { v: 1, type: "lingo_didsync_sealed", n, iv: url64(iv), data: bytesToBase64(new Uint8Array(data)) };
}

export async function unseal(key: CryptoKey, senderNonce: string, msg: Sealed) {
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unurl(msg.iv), additionalData: aad(senderNonce, msg.n) },
    key, base64ToBytes(msg.data));
  return decodeSync(new Uint8Array(bytes));
}
