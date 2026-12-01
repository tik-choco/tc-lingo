import { MistBuildBanner } from "../components/MistBuildBanner";
import { useEffect, useRef, useState } from "preact/hooks";
import { Sparkles, Volume2, X } from "lucide-preact";
import { LlmSettings, ModelPicker, Switch, useLlmConfig } from "@tik-choco/mistai/preact";
import { loadSettings, subscribeSettings, llmLocalAdapter, addTargetLanguage, removeTargetLanguage,
  normalizePracticeSubjects, PRACTICE_SUBJECTS_MAX_LENGTH, normalizeReviewLimit, REVIEW_LIMITS, saveSettings, setAutoExtractCards, setShowReadingAids, setAutoOrganizeCards, setTtsVoiceOverride, voiceRefKey } from "../lib/settings";
import { isPracticeScene, PRACTICE_SCENES, sceneLabelKey } from "../lib/intents";
import { resolveVoice } from "../lib/llmConfig";
import { languageVoiceRows } from "../lib/ttsVoiceByLanguage";
import { CHAT_TASK_GROUPS, decisionTargetForApp } from "../lib/llmConnection";
import { testDecisionTarget } from "../lib/decision";
import { CEFR_BANDS, computedBand, loadLevels, setLevelOverride, subscribeLevels } from "../lib/level";
import type { CefrBand } from "../types";
import { languageDisplayName } from "../lib/languages";
import { LanguageSelect } from "../components/LanguageSelect";
import { requestOnboarding } from "../lib/onboarding";
import { useSpeech } from "../hooks/useSpeech";
import { getSyncState, subscribeSync } from "../lib/sync/session";
import { SyncPanel } from "../components/SyncPanel";
import { DidSyncPanel } from "../components/DidSyncPanel";
import { getUiLanguage, t } from "../i18n";
import { vaultMessage } from "@tik-choco/mistvault";
import { VaultPanel } from "@tik-choco/mistvault/preact";
import { vault } from "../lib/vault";
import { AgentToolsPanel } from "../components/AgentToolsPanel";
import { lingoTools } from "../lib/agent-tools/tools";
import { startAgentTools } from "../lib/agent-tools/provider";
import type { ProviderStatus } from "@tik-choco/mistlib-mcp";

function UnpairedAgentToolsPanel() {
  const provider = startAgentTools();
  const [status, setStatus] = useState<ProviderStatus>(() => provider?.status ?? { state: "error" });
  useEffect(() => provider ? provider.onStatus(setStatus) : undefined, [provider]);
  return <AgentToolsPanel status={status.state} fingerprint={status.fingerprint}
    error={provider ? undefined : t("agent-tools-unavailable")}
    tools={lingoTools.map(({ name, definition }) => ({
      name, title: t(`agent-tools-${name}`), readOnly: definition.annotations.readOnlyHint === true,
    }))}
    onPair={async code => { if (!provider) throw new Error(t("agent-tools-unavailable")); await provider.pair(code); }}
    onUnpair={async () => { if (!provider) throw new Error(t("agent-tools-unavailable")); await provider.unpair(); }} />;
}

const MIN_LEVEL_SAMPLES = 3;
const TTS_SAMPLE_TEXT: Record<string, string> = {
  English: "Hello, nice to meet you.",
  Japanese: "こんにちは、はじめまして。",
  Korean: "안녕하세요, 만나서 반갑습니다.",
  "Chinese (Simplified)": "你好,很高兴认识你。",
  "Chinese (Traditional)": "你好,很高興認識你。",
  Spanish: "Hola, mucho gusto.",
  French: "Bonjour, enchanté.",
  German: "Hallo, freut mich.",
};

const TTS_TEST_ID = "settings-tts-test";


export function AiSettings() {
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);
  const { config } = useLlmConfig();
  const decisionTarget = decisionTargetForApp();
  const decisionTest = useRef<AbortController | null>(null);
  const [decisionStatus, setDecisionStatus] = useState<"testing" | "ok" | "error" | null>(null);
  useEffect(() => {
    setDecisionStatus(null);
    return () => {
      decisionTest.current?.abort();
      decisionTest.current = null;
    };
  }, [decisionTarget?.baseUrl, decisionTarget?.model, decisionTarget?.apiKey]);

  async function testDecision() {
    if (!decisionTarget || decisionTest.current) return;
    const controller = new AbortController();
    decisionTest.current = controller;
    setDecisionStatus("testing");
    const ok = await testDecisionTarget(decisionTarget, controller.signal);
    if (decisionTest.current !== controller) return;
    decisionTest.current = null;
    setDecisionStatus(ok ? "ok" : "error");
  }

  const speech = useSpeech();
  const target = resolveVoice(config, "tts");
  const rows = languageVoiceRows([...settings.targetLanguages, settings.nativeLanguage]);
  const voices = target ? settings.ttsVoicesByRef[voiceRefKey(target)] ?? {} : {};
  return <LlmSettings
    tasks={CHAT_TASK_GROUPS.map(id => ({
      id, label: t("ai-task-group-" + id), tip: t("ai-task-group-" + id + "-hint"), reasoning: id !== "card-organize",
    }))}
    localSettings={llmLocalAdapter}
    voice={{ tts: {} }}
    locale={getUiLanguage()}
    extraSections={tab => tab === "tasks" && <>
      <section class="card-panel">
        <div class="provider-task-row">
          <span>{t("ai-task-decision")}</span>
          <ModelPicker providers={config.providers} recent={settings.recentModels} name="decision"
            label={t("ai-task-decision")} clearLabel={t("ai-decision-disabled")}
            value={settings.tasks.decision?.ref} onChange={(ref) => {
              const current = loadSettings();
              const tasks = { ...current.tasks };
              if (ref) tasks.decision = { ref, reasoningEffort: "none" };
              else delete tasks.decision;
              saveSettings({ ...current, tasks });
            }} />
        </div>
        <p class="hint-text">{t("ai-decision-hint")}</p>
        <div class="button-row">
          <button type="button" onClick={testDecision} disabled={!decisionTarget || decisionStatus === "testing"}>
            {t("ai-decision-test")}
          </button>
          {decisionStatus && (
            <span role="status" class={decisionStatus === "error" ? "error-text" : "hint-text"}>
              {t("ai-decision-test-" + decisionStatus)}
            </span>
          )}
        </div>
      </section>
      <section class="card-panel lingo-voice-settings">
        <div class="button-row"><button type="button" disabled={!speech.supported}
          onClick={() => speech.speak(TTS_SAMPLE_TEXT[settings.activeLanguage] ?? TTS_SAMPLE_TEXT.English, settings.activeLanguage, TTS_TEST_ID)}>
          <Volume2 size={15} />{speech.loadingId === TTS_TEST_ID ? t("settings-tts-test-loading") : speech.speakingId === TTS_TEST_ID ? t("settings-tts-test-stop") : t("settings-tts-test-button")}
        </button></div>
        {speech.speechError && <p class="error-text">{speech.speechError}</p>}
        {target && rows.length > 0 && <div class="field-grid">
          <h3 class="settings-subheading">{t("settings-tts-per-language-heading")}</h3>
          <p class="hint-text">{t("settings-tts-per-language-hint")}</p>
          {rows.map(row => {
            const label = row.languages.map(languageDisplayName).join(" / ");
            return <label class="lingo-voice-row" key={voiceRefKey(target) + row.subtag}>
              <span>{label}</span><input type="text" value={voices[row.subtag] ?? ""}
                placeholder={t("settings-tts-per-language-voice-placeholder")}
                aria-label={t("settings-tts-per-language-voice-aria-label", { language: label })}
                onBlur={event => setTtsVoiceOverride(target, row.subtag, event.currentTarget.value)}
                onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
            </label>;
          })}
        </div>}
      </section>
    </>} />;
}

type SettingsTab = "general" | "ai" | "sync";
const TABS: { id: SettingsTab; labelKey: string }[] = [
  { id: "general", labelKey: "settings-tab-general" }, { id: "ai", labelKey: "ai-settings" }, { id: "sync", labelKey: "settings-tab-sync" },
];

export function SettingsView({ pendingVaultCode, onVaultLinkHandled }: {
  pendingVaultCode: string | null;
  onVaultLinkHandled: () => void;
}) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => {
    const state = getSyncState();
    return pendingVaultCode || state.pendingJoinRoomId || state.phase !== "idle" ? "sync" : "general";
  });
  const [syncState, setSyncState] = useState(getSyncState);
  useEffect(() => subscribeSync(() => setSyncState(getSyncState())), []);
  const qrSyncActive = !!syncState.pendingJoinRoomId || syncState.phase !== "idle";
  useEffect(() => { if (pendingVaultCode) setActiveTab("sync"); }, [pendingVaultCode]);
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);
  const [levelRecords, setLevelRecords] = useState(loadLevels);
  useEffect(() => subscribeLevels(() => setLevelRecords(loadLevels())), []);
  function updateSettings(patch: Partial<typeof settings>) { saveSettings({ ...loadSettings(), ...patch }); }

  function updateReviewLimit(field: keyof typeof REVIEW_LIMITS, input: HTMLInputElement) {
    const value = normalizeReviewLimit(field, input.valueAsNumber);
    input.value = String(value);
    updateSettings({ [field]: value });
  }
  return <div class="view-container settings-view">
    <div class="lingo-settings-tab-bar" role="tablist" aria-label={t("settings-tabs-aria-label")}>
      {TABS.map(tab => <button key={tab.id} type="button" role="tab" class={"lingo-settings-tab" + (activeTab === tab.id ? " active" : "")}
        aria-selected={activeTab === tab.id} onClick={() => setActiveTab(tab.id)}>{t(tab.labelKey)}</button>)}
    </div>
      {activeTab === "general" && (
        <div class="settings-tab-panel" role="tabpanel">
          <section class="card-panel">
            <h2>{t("settings-getting-started-heading")}</h2>
            <p class="hint-text">{t("settings-getting-started-hint")}</p>
            <div class="button-row">
              <button type="button" onClick={requestOnboarding}>
                <Sparkles size={15} />
                {t("settings-show-onboarding-button")}
              </button>
            </div>
          </section>

          <section class="card-panel">
            <h2>{t("settings-target-language-heading")}</h2>
            <div class="field-grid">
              <div class="field-grid">
                <label>{t("settings-target-language-label")}</label>
                <div class="language-chip-list">
                  {settings.targetLanguages.map((lang) => (
                    <span class="language-chip" key={lang}>
                      {languageDisplayName(lang)}
                      <button
                        type="button"
                        disabled={settings.targetLanguages.length <= 1}
                        title={t("settings-remove-language-title")}
                        aria-label={t("settings-remove-language", { language: languageDisplayName(lang) })}
                        onClick={() => {
                          removeTargetLanguage(lang);
                          setSettings(loadSettings());
                        }}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
                <LanguageSelect
                  value=""
                  onChange={(lang) => {
                    addTargetLanguage(lang);
                    setSettings(loadSettings());
                  }}
                  exclude={settings.targetLanguages}
                  placeholder={t("settings-add-language-placeholder")}
                  ariaLabel={t("settings-add-language-aria-label")}
                />
              </div>
              <label>
                {t("settings-native-language-label")}
                <LanguageSelect
                  value={settings.nativeLanguage}
                  onChange={(lang) => updateSettings({ nativeLanguage: lang })}
                  ariaLabel={t("settings-native-language-aria-label")}
                />
              </label>
              <p class="hint-text">{t("settings-native-language-hint")}</p>
            </div>
          </section>

          <section class="card-panel">
            <h2>{t("settings-review-heading")}</h2>
            <div class="field-grid">
              <label>
                {t("settings-review-session-limit")}
                <input
                  type="number"
                  min={REVIEW_LIMITS.reviewSessionLimit.min}
                  max={REVIEW_LIMITS.reviewSessionLimit.max}
                  value={settings.reviewSessionLimit}
                  onChange={(e) => updateReviewLimit("reviewSessionLimit", e.currentTarget)}
                />
              </label>
              <label>
                {t("settings-review-new-per-day")}
                <input
                  type="number"
                  min={REVIEW_LIMITS.newCardsPerDay.min}
                  max={REVIEW_LIMITS.newCardsPerDay.max}
                  value={settings.newCardsPerDay}
                  onChange={(e) => updateReviewLimit("newCardsPerDay", e.currentTarget)}
                />
              </label>
            </div>
          </section>

          <section class="card-panel">
            <h2>{t("settings-practice-heading")}</h2>
            <div class="field-grid">
              <label>
                {t("settings-practice-subjects-label")}
                <textarea
                  rows={3}
                  maxLength={PRACTICE_SUBJECTS_MAX_LENGTH}
                  value={settings.practiceSubjects}
                  placeholder={t("settings-practice-subjects-placeholder")}
                  onChange={(e) => {
                    const value = normalizePracticeSubjects(e.currentTarget.value);
                    e.currentTarget.value = value;
                    updateSettings({ practiceSubjects: value });
                  }}
                />
              </label>
              <label>
                {t("settings-practice-scene-label")}
                <select value={settings.practiceScene} onChange={(e) => {
                  const value = e.currentTarget.value;
                  updateSettings({ practiceScene: isPracticeScene(value) ? value : "" });
                }}>
                  {PRACTICE_SCENES.map((scene) => (
                    <option key={scene} value={scene}>{t(sceneLabelKey(scene))}</option>
                  ))}
                </select>
              </label>
            </div>
          </section>

          <section class="card-panel">
            <h2>{t("settings-automation-heading")}</h2>

            <div class="field-grid">
              <div class="toggle-row">
                <Switch label={t("settings-auto-extract-label")} checked={settings.autoExtractCards} onChange={setAutoExtractCards} />
                {t("settings-auto-extract-label")}
              </div>
              <p class="hint-text">{t("settings-auto-extract-hint")}</p>
            </div>

            <div class="field-grid">
              <div class="toggle-row">
                <Switch label={t("settings-reading-aids-label")} checked={settings.showReadingAids} onChange={setShowReadingAids} />
                {t("settings-reading-aids-label")}
              </div>
              <p class="hint-text">{t("settings-reading-aids-hint")}</p>
            </div>

            <div class="field-grid">
              <div class="toggle-row">
                <Switch label={t("settings-auto-organize-label")} checked={settings.autoOrganizeCards} onChange={setAutoOrganizeCards} />
                {t("settings-auto-organize-label")}
              </div>
              <p class="hint-text">{t("settings-auto-organize-hint")}</p>
            </div>

            <div class="field-grid">
              <h3 class="settings-subheading">{t("settings-level-heading")}</h3>
              <p class="hint-text">{t("settings-level-hint")}</p>
              <div class="level-panel">
                {settings.targetLanguages.map((lang) => {
                  const record = levelRecords.find((r) => r.language === lang) ?? null;
                  const band = computedBand(record);
                  const remaining = Math.max(0, MIN_LEVEL_SAMPLES - (record?.samples ?? 0));
                  return (
                    <div class="level-row" key={lang}>
                      <span class="level-row-language">{languageDisplayName(lang)}</span>
                      <span class="level-row-estimate">
                        {band ? (
                          <>
                            <span class="level-row-band">{band}</span>
                            <span>{t("settings-level-samples", { count: record?.samples ?? 0 })}</span>
                          </>
                        ) : (
                          <span>{t("settings-level-estimating", { count: remaining })}</span>
                        )}
                      </span>
                      <select
                        class="level-row-select"
                        value={record?.override ?? ""}
                        onChange={(e) => setLevelOverride(lang, (e.target as HTMLSelectElement).value as CefrBand | "")}
                        aria-label={t("settings-level-override-aria-label", { language: languageDisplayName(lang) })}
                      >
                        <option value="">{t("settings-level-override-auto")}</option>
                        {CEFR_BANDS.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      )}


    {activeTab === "ai" && <div class="settings-tab-panel" role="tabpanel"><AiSettings /></div>}
    {activeTab === "sync" && <div class="settings-tab-panel" role="tabpanel">
      <div class="card-panel settings-vault">
        {pendingVaultCode && <div class="mv-confirm" role="group" aria-label={vaultMessage(getUiLanguage(), "confirm")}>
          <p>{vaultMessage(getUiLanguage(), "confirmation")}</p>
          <div class="mv-row">
            <button type="button" onClick={() => {
              if (vault.importCode(pendingVaultCode)) {
                if (vault.getView().mode === "off") vault.enable();
                onVaultLinkHandled();
              }
            }}>{vaultMessage(getUiLanguage(), "confirm")}</button>
            <button type="button" onClick={onVaultLinkHandled}>{vaultMessage(getUiLanguage(), "cancel")}</button>
          </div>
        </div>}
        <VaultPanel controller={vault} locale={getUiLanguage()} appName="TC Lingo" />
      </div>
      <UnpairedAgentToolsPanel />
      <DidSyncPanel enabled={settings.didAutoSync} />
      {/* QR/invite sync is the fallback for devices without a mistl-issued
          DID link; collapsed unless a session or deep-link join is active. */}
      <details class="sync-fallback" open={qrSyncActive}>
        <summary>{t("settings-sync-fallback-summary")}</summary>
        <SyncPanel />
      </details>
    </div>}
    <footer style={{ padding: "12px 0" }}><MistBuildBanner view="settings" /></footer>
  </div>;
}
