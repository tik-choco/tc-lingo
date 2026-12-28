import { loadJson, saveJson } from "../storage";

// One key per device, never deleted: a shared list would lose entries when
// two tabs write at once.
const name = (leaf: string) => "did-sync-hybrid-v1:" + leaf;

/** True once this browser has completed a hybrid key exchange with the device. */
export const isHybridPeer = (leaf: string) => loadJson<unknown>(name(leaf), false) === true;
export function rememberHybridPeer(leaf: string) {
  if (!isHybridPeer(leaf)) saveJson(name(leaf), true);
}
