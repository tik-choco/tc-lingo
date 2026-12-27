// Manual backup file: save this device's learning data, or check a file and
// merge it. Works on one device, offline. All data rules live in lib/backup.ts.
import { useRef, useState } from "preact/hooks";
import { Download, Upload } from "lucide-preact";
import {
  BACKUP_STORES, BackupError, createBackup, isEmptyBackup, MAX_BACKUP_BYTES, parseBackup, restoreBackup,
  type BackupContents, type RestoreSummary,
} from "../lib/backup";
import { languageDisplayName } from "../lib/languages";
import { loadSettings } from "../lib/settings";
import type { SyncStoreName } from "../lib/sync/types";
import { getUiLanguage, t } from "../i18n";

const STORE_LABEL_KEYS: Record<SyncStoreName, string> = {
  cards: "settings-sync-store-cards",
  topics: "settings-sync-store-topics",
  attempts: "settings-sync-store-attempts",
  passages: "settings-sync-store-passages",
  conversations: "settings-sync-store-conversations",
  levels: "settings-sync-store-levels",
};

type Status =
  | { kind: "idle" }
  | { kind: "saved"; filename: string; cards: number }
  | { kind: "error"; key: string }
  | { kind: "confirm"; filename: string; contents: BackupContents }
  | { kind: "restored"; summary: RestoreSummary; missingLanguages: string[] };

function errorKey(error: unknown): string {
  return `settings-backup-error-${error instanceof BackupError ? error.code : "invalid"}`;
}

function download(filename: string, json: string): void {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Some browsers read the blob after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function Row({ label, value }: { label: string; value: string }) {
  return <li class="sync-summary-row">
    <span class="sync-summary-store">{label}</span>
    <span class="sync-summary-counts">{value}</span>
  </li>;
}

export function BackupPanel() {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const fileInput = useRef<HTMLInputElement>(null);

  function save() {
    try {
      const { filename, json, contents } = createBackup();
      if (isEmptyBackup(contents)) {
        setStatus({ kind: "error", key: "settings-backup-error-empty" });
        return;
      }
      download(filename, json);
      setStatus({ kind: "saved", filename, cards: contents.counts.cards });
    } catch (error) {
      console.warn("tc-lingo: backup failed", error);
      setStatus({ kind: "error", key: errorKey(error) });
    }
  }

  async function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    try {
      if (file.size > MAX_BACKUP_BYTES) throw new BackupError("too-large");
      const contents = parseBackup(await file.arrayBuffer());
      setStatus({ kind: "confirm", filename: file.name, contents });
    } catch (error) {
      setStatus({ kind: "error", key: errorKey(error) });
    } finally {
      input.value = ""; // Lets the same file be chosen again.
    }
  }

  function restore(contents: BackupContents) {
    try {
      const summary = restoreBackup(contents);
      // Cards show only for languages being learned, and settings are not in the file.
      const { targetLanguages } = loadSettings();
      const missingLanguages = [...new Set(contents.data.cards.map((card) => card.language))]
        .filter((language) => language && !targetLanguages.includes(language));
      setStatus({ kind: "restored", summary, missingLanguages });
    } catch (error) {
      console.warn("tc-lingo: restore failed", error);
      setStatus({ kind: "error", key: errorKey(error) });
    }
  }

  const changedStores = status.kind === "restored"
    ? BACKUP_STORES.filter((store) => status.summary.stores[store].added + status.summary.stores[store].updated > 0)
    : [];

  return (
    <section class="card-panel" id="settings-backup">
      <h2>{t("settings-backup-heading")}</h2>
      <p class="hint-text">{t("settings-backup-intro")}</p>
      <ul class="hint-text backup-scope">
        <li>{t("settings-backup-included")}</li>
        <li>{t("settings-backup-excluded")}</li>
        <li>{t("settings-backup-privacy")}</li>
      </ul>
      <div class="button-row">
        <button type="button" class="primary-button" onClick={save}>
          <Download size={15} />{t("settings-backup-save-button")}
        </button>
        <button type="button" onClick={() => fileInput.current?.click()}>
          <Upload size={15} />{t("settings-backup-choose-button")}
        </button>
        <input ref={fileInput} type="file" accept=".json,application/json" hidden
          aria-label={t("settings-backup-choose-button")} onChange={(event) => void choose(event.currentTarget)} />
      </div>

      <div aria-live="polite" class="backup-result">
        {status.kind === "error" && <p class="error-text">{t(status.key)}</p>}
        {status.kind === "saved" && <>
          <p>{t("settings-backup-saved", { cards: status.cards, filename: status.filename })}</p>
          <p class="hint-text">{t("settings-backup-saved-hint")}</p>
        </>}
        {status.kind === "confirm" && <>
          <h3 class="settings-subheading">{t("settings-backup-confirm-heading")}</h3>
          <p class="hint-text">{t("settings-backup-confirm-file", {
            date: new Date(status.contents.exportedAt).toLocaleString(getUiLanguage()),
            filename: status.filename,
          })}</p>
          <ul class="sync-summary-list">
            {BACKUP_STORES.map((store) => <Row key={store} label={t(STORE_LABEL_KEYS[store])}
              value={String(status.contents.counts[store])} />)}
            <Row label={t("settings-backup-reviews")}
              value={t("settings-backup-review-days", { count: status.contents.reviewDays })} />
          </ul>
          <p class="hint-text">{t("settings-backup-confirm-hint")}</p>
          <div class="button-row">
            <button type="button" class="primary-button" onClick={() => restore(status.contents)}>
              {t("settings-backup-restore-button")}
            </button>
            <button type="button" onClick={() => setStatus({ kind: "idle" })}>{t("settings-sync-confirm-cancel")}</button>
          </div>
        </>}
        {status.kind === "restored" && <>
          <h3 class="settings-subheading">{t("settings-backup-restored-heading")}</h3>
          {changedStores.length === 0 && status.summary.reviews === 0
            ? <p class="hint-text">{t("settings-backup-no-changes")}</p>
            : <ul class="sync-summary-list">
              {changedStores.map((store) => <Row key={store} label={t(STORE_LABEL_KEYS[store])}
                value={t("settings-backup-restored-counts", status.summary.stores[store])} />)}
              {status.summary.reviews > 0 && <Row label={t("settings-backup-reviews")}
                value={t("settings-backup-restored-reviews", { count: status.summary.reviews })} />}
            </ul>}
          {status.summary.skippedDeleted > 0 &&
            <p class="hint-text">{t("settings-backup-skipped-deleted", { count: status.summary.skippedDeleted })}</p>}
          {status.missingLanguages.length > 0 && <p>{t("settings-backup-missing-languages", {
            languages: status.missingLanguages.map(languageDisplayName).join(", "),
          })}</p>}
        </>}
      </div>
    </section>
  );
}
