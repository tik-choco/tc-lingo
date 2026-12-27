// Manual one-file backup of this device's learning data (設定 > 同期・バックアップ).
//
// Reuses the vault adapter for everything that matters: its projection (only
// known learning fields, so no settings, API keys, IDs/keys or vault codes),
// its strict parser, the same LWW merge as sync, and its rollback-on-failure
// writes. This module adds the file envelope and two additive-only rules:
// - Deletion records are neither exported nor imported, so restoring a file
//   can never remove something this device still has.
// - This device's own deletions stay in force. A record deleted here after
//   the backup is not brought back; it is counted in `skippedDeleted`.
import { loadAllReviewDays, loadReviewActivity, localDateKey } from "./activityLog";
import type { ReviewActivityByDevice } from "./activityLog";
import { loadCards } from "./cards";
import { notifyStorageChanged } from "./storage";
import { buildSyncSnapshot } from "./sync/snapshot";
import type { SyncStoreName } from "./sync/types";
import { createVaultAdapter, type VaultState } from "./vault/adapter";

const FORMAT = "tc-lingo-backup";
const VERSION = 1;
// Matches the vault parser's own limit, plus room for the envelope.
export const MAX_BACKUP_BYTES = 32 * 1024 * 1024 + 1024;

export const BACKUP_STORES: SyncStoreName[] = ["cards", "topics", "attempts", "passages", "conversations", "levels"];

/** `invalid`: not a readable backup. `version`: made by a newer app.
 * `too-large`: over the size limit. `read`: local data could not be read.
 * `save`: writing failed. The UI maps these to messages. */
export type BackupErrorCode = "invalid" | "version" | "too-large" | "read" | "save";

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode, cause?: unknown) {
    super(`Backup error: ${code}`, { cause });
    this.code = code;
  }
}

export interface BackupContents {
  exportedAt: string;
  counts: Record<SyncStoreName, number>;
  /** Days with at least one recorded review. */
  reviewDays: number;
  data: VaultState;
}

export interface RestoreSummary {
  stores: Record<SyncStoreName, { added: number; updated: number }>;
  /** Reviews added to the activity history. */
  reviews: number;
  /** Records left out because they were deleted on this device. */
  skippedDeleted: number;
}

function keyOf(item: { id?: string; language?: string }, store: SyncStoreName): string {
  return (store === "levels" ? item.language : item.id)!;
}

function perStore<T>(make: (store: SyncStoreName) => T): Record<SyncStoreName, T> {
  return Object.fromEntries(BACKUP_STORES.map((store) => [store, make(store)])) as Record<SyncStoreName, T>;
}

function countReviewDays(devices: ReviewActivityByDevice = {}): number {
  return new Set(Object.values(devices).flatMap((days) => Object.keys(days))).size;
}

function describe(exportedAt: string, data: VaultState): BackupContents {
  return {
    exportedAt,
    counts: perStore((store) => data[store].length),
    reviewDays: countReviewDays(data.reviewActivity),
    data,
  };
}

export function isEmptyBackup(contents: BackupContents): boolean {
  return contents.reviewDays === 0 && BACKUP_STORES.every((store) => contents.counts[store] === 0);
}

/** Decks from before the review log existed get it from their cards, as opening History does. */
function seedReviewActivity(): void {
  if (loadCards().length) loadReviewActivity(loadCards);
}

export function createBackup(now = new Date()): { filename: string; json: string; contents: BackupContents } {
  try {
    seedReviewActivity();
    const data: VaultState = { ...(createVaultAdapter().snapshot() as VaultState), tombstones: [] };
    const exportedAt = now.toISOString();
    return {
      filename: `tc-lingo-backup-${localDateKey(now)}.json`,
      json: JSON.stringify({ format: FORMAT, version: VERSION, exportedAt, data }),
      contents: describe(exportedAt, data),
    };
  } catch (error) {
    throw new BackupError("read", error);
  }
}

/** Validates a whole file before anything is written; one bad record rejects it. */
export function parseBackup(bytes: ArrayBuffer | Uint8Array): BackupContents {
  if (bytes.byteLength > MAX_BACKUP_BYTES) throw new BackupError("too-large");
  let file: Record<string, unknown> | null;
  try {
    // `fatal` rejects damaged bytes instead of replacing them with "�".
    file = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown> | null;
  } catch (error) {
    throw new BackupError("invalid", error);
  }
  if (file === null || typeof file !== "object" || file.format !== FORMAT) throw new BackupError("invalid");
  if (typeof file.version === "number" && file.version > VERSION) throw new BackupError("version");
  if (file.version !== VERSION || typeof file.exportedAt !== "string" || !Number.isFinite(Date.parse(file.exportedAt))) {
    throw new BackupError("invalid");
  }
  try {
    return describe(file.exportedAt, { ...createVaultAdapter().parse(file.data), tombstones: [] });
  } catch (error) {
    throw new BackupError("invalid", error);
  }
}

function countReviews(): number {
  return Object.values(loadAllReviewDays())
    .reduce((total, languages) => Object.values(languages).reduce((sum, count) => sum + count, total), 0);
}

/** Merges a parsed backup into local data. Safe to repeat: a second run changes nothing. */
export function restoreBackup(contents: BackupContents): RestoreSummary {
  // The adapter is synchronous; its interface only allows for async ones.
  const adapter = createVaultAdapter();
  let next: VaultState;
  try {
    seedReviewActivity();
    next = adapter.merge(adapter.snapshot() as VaultState, contents.data);
  } catch (error) {
    throw new BackupError("read", error);
  }
  const before = buildSyncSnapshot();
  const reviewsBefore = countReviews();
  try {
    adapter.apply(next);
  } catch (error) {
    throw new BackupError("save", error);
  } finally {
    // apply() labels its writes "vault", which the live vault ignores as its
    // own. Announce them as a local edit so an enabled vault saves them too.
    notifyStorageChanged("cards-v1", "local");
  }
  const after = buildSyncSnapshot();
  let skippedDeleted = 0;
  const stores = perStore((store) => {
    const old = new Map(before[store].map((item) => [keyOf(item, store), item.updatedAt]));
    const saved = new Set(after[store].map((item) => keyOf(item, store)));
    skippedDeleted += contents.data[store].filter((item) => !saved.has(keyOf(item, store))).length;
    const counts = { added: 0, updated: 0 };
    for (const item of after[store]) {
      const previous = old.get(keyOf(item, store));
      if (previous === undefined) counts.added++;
      else if (previous !== item.updatedAt) counts.updated++;
    }
    return counts;
  });
  return { stores, reviews: Math.max(0, countReviews() - reviewsBefore), skippedDeleted };
}
