import { useEffect, useRef, useState } from "preact/hooks";
import "@tik-choco/mistai/ui.css";
import "@tik-choco/mistvault/ui.css";
import {
  BookOpen,
  ExternalLink,
  History,
  Keyboard,
  Languages,
  Layers,
  MessagesSquare,
  Moon,
  PenLine,
  Repeat2,
  Settings as SettingsIcon,
  Sun,
} from "lucide-preact";
import type { MainTab } from "./types";
import { familyAppUrl } from "./lib/familyApps";
import { onHashChange, readHash, writeHash } from "./lib/hashRoute";
import { takePresentationDraft, type PresentationDraft } from "./lib/presentationDraft";
import type { HashState } from "./lib/hashRoute";
import { startLeaderboard, stopLeaderboard } from "./lib/leaderboard/session";
import { startDidSync } from "./lib/sync/didSync";
import { requestSyncJoin } from "./lib/sync/session";
import { useTheme } from "./hooks/useTheme";
import { paneEnterClass, useEnterDirection } from "./hooks/useEnterDirection";
import { PracticeView } from "./views/PracticeView";
import { ReadingView } from "./views/ReadingView";
import { TalkView } from "./views/TalkView";
import { ReviewView } from "./views/ReviewView";
import { CardsView } from "./views/CardsView";
import { HistoryView } from "./views/HistoryView";
import { SettingsView, type SettingsTab } from "./views/SettingsView";
import { Onboarding } from "./components/Onboarding";
import { KeyboardHelp } from "./components/KeyboardHelp";
import { AssistantChat } from "./components/AssistantChat";
import { markOnboardingDone, shouldShowOnboarding, subscribeOnboardingRequests } from "./lib/onboarding";
import { loadSettings, setActiveLanguage, subscribeSettings } from "./lib/settings";
import { CHAT_TASK_GROUPS, connectionForTask } from "./lib/llmConnection";
import { languageDisplayName } from "./lib/languages";
import { applyUiLanguageForNative, getUiSourceMessages, setUiOverlay, subscribeUiMessages, t } from "./i18n";
import { translateUiMessages } from "./lib/uiTranslation";
import { useLlmConnection } from "./hooks/useLlmConnection";
import { useLlmConfig, useRoomProviders } from "@tik-choco/mistai/preact";
import { rooms } from "./lib/network";
import { isEditableTarget, SHORTCUT_PRIORITY } from "./lib/keyboard";
import { useShortcuts } from "./hooks/useShortcuts";
import { runCardAutoOrganize } from "./lib/cardAutoOrganize";
import { takeVaultLink } from "./lib/vault/link";

// `#/sync/<roomId>` deep link (opened e.g. by scanning the sync QR code):
// stage the join for 設定 > 同期 to confirm, and rewrite the hash immediately
// so a refresh doesn't re-trigger the prompt. Called synchronously — both
// where `tab` is first computed (so SettingsView's own initial-tab check,
// which reads getSyncState() at mount, sees pendingJoinRoomId already set —
// a useEffect would run too late, after SettingsView's first render) and
// from the hashchange handler for a same-session navigation.
function handleSyncDeepLink(state: HashState) {
  if (!state.syncRoomId) return;
  requestSyncJoin(state.syncRoomId);
  writeHash("settings");
}

const TABS: { id: MainTab; labelKey: string; icon: typeof PenLine }[] = [
  { id: "practice", labelKey: "app-tab-practice", icon: PenLine },
  { id: "reading", labelKey: "app-tab-reading", icon: BookOpen },
  { id: "talk", labelKey: "app-tab-talk", icon: MessagesSquare },
  { id: "review", labelKey: "app-tab-review", icon: Repeat2 },
  { id: "cards", labelKey: "app-tab-cards", icon: Layers },
  { id: "history", labelKey: "app-tab-history", icon: History },
  { id: "settings", labelKey: "app-tab-settings", icon: SettingsIcon },
];

const TAB_ORDER = TABS.map((t) => t.id);
const MOBILE_QUERY = "(max-width: 640px)";

export function App({ initialVaultCode = null, initialPresentation }: {
  initialVaultCode?: string | null;
  initialPresentation?: PresentationDraft;
}) {
  const { theme, toggleTheme } = useTheme();
  const [pendingVaultCode, setPendingVaultCode] = useState(initialVaultCode);
  const [presentation, setPresentation] = useState(initialPresentation);
  // Bumped when a draft arrives in an already open tab, so PracticeView
  // restarts on the draft instead of staying on its current topic.
  const [presentationImport, setPresentationImport] = useState(0);
  const [tab, setTab] = useState<MainTab>(() => {
    const state = readHash();
    handleSyncDeepLink(state);
    return initialVaultCode ? "settings" : initialPresentation ? "practice" : state.tab ?? "practice";
  });
  const [initialSettingsTab, setInitialSettingsTab] = useState<SettingsTab>("general");
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => subscribeSettings(() => setSettings(loadSettings())), []);
  useEffect(() => {
    startLeaderboard();
    return stopLeaderboard;
  }, []);
  useEffect(startDidSync, []);
  const dir = useEnterDirection(TAB_ORDER, tab);
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const assistantModal = assistantOpen && mobile;

  // The UI language follows the native language (i18n/index.ts). Re-render
  // the whole tree whenever the active message table changes (language
  // switch, or an LLM-translated overlay arriving).
  const { connection: uiConnection } = useLlmConnection("ui-translation");
  const uiConnectionKey = JSON.stringify(uiConnection);
  const { config } = useLlmConfig();
  const [, setMessagesVersion] = useState(0);
  useEffect(() => subscribeUiMessages(() => setMessagesVersion((v) => v + 1)), []);

  // The onboarding wizard includes the same AI settings surface. It would
  // cover a draft handed over by Presenter, so it waits for the next launch.
  const [onboarding, setOnboarding] = useState<"first-run" | "guide" | null>(() =>
    !initialPresentation && !connectionForTask("practice") && shouldShowOnboarding() ? "first-run" : null,
  );
  const showOnboarding = onboarding !== null;
  const [sampleOpen, setSampleOpen] = useState(false);
  const sampleCorrectionRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => subscribeOnboardingRequests(() => setOnboarding("guide")), []);

  useRoomProviders({ config, roomProvide: settings.roomProvide, consumers: rooms,
    taskRefs: [...CHAT_TASK_GROUPS, "decision"].map(id => settings.tasks[id]?.ref), settingsOpen: tab === "settings" || showOnboarding });

  // Silent background card-deck cleanup (settings.autoOrganizeCards) — see
  // lib/cardAutoOrganize.ts's header comment. Fire-and-forget: the function
  // re-reads settings/connections itself and is internally gated by a
  // cooldown, so a plain mount-only effect is enough — no need to re-run on
  // every unrelated settings change.
  useEffect(() => {
    void runCardAutoOrganize();
  }, []);

  // Languages without a built-in dictionary get their UI strings translated
  // once by the configured LLM and cached; until that resolves (or if no LLM
  // is configured/reachable) the UI shows English.
  const uiTranslationInFlight = useRef("");
  useEffect(() => {
    if (applyUiLanguageForNative(settings.nativeLanguage) !== "needs-translation") return;
    const conn = uiConnection;
    if (!conn) return;
    const language = settings.nativeLanguage;
    if (uiTranslationInFlight.current === language) return;
    uiTranslationInFlight.current = language;
    void translateUiMessages({ connection: conn, language, messages: getUiSourceMessages() })
      .then((messages) => setUiOverlay(language, messages))
      .catch(() => {
        // No usable LLM or an unparsable answer: the UI stays in English.
      })
      .finally(() => {
        if (uiTranslationInFlight.current === language) uiTranslationInFlight.current = "";
      });
    // Compare the resolved task's value so changes to its ref or endpoint
    // retry translation without reacting to unrelated settings edits.
  }, [settings.nativeLanguage, uiConnectionKey]);

  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    if (sampleOpen) sampleCorrectionRef.current?.focus();
  }, [sampleOpen]);

  useEffect(
    () =>
      onHashChange((state) => {
        const code = takeVaultLink();
        setInitialSettingsTab("general");
        if (code) {
          setPendingVaultCode(code);
          setTab("settings");
          return;
        }
        const draft = takePresentationDraft();
        if (draft) {
          setPresentation(draft);
          setPresentationImport((n) => n + 1);
          setSampleOpen(false);
          setTab("practice");
          return;
        }
        if (state.tab) setTab(state.tab);
        handleSyncDeepLink(state);
      }),
    [],
  );

  function selectTab(next: MainTab, settingsTab: SettingsTab = "general") {
    if (next !== "practice") setSampleOpen(false);
    setInitialSettingsTab(settingsTab);
    setTab(next);
    writeHash(next);
  }

  // First-run wizard: shown once on a fresh install, and re-openable from the
  // settings screen. Closing it (any path) marks onboarding done.
  function closeOnboarding() {
    markOnboardingDone();
    setOnboarding(null);
  }

  function openSample() {
    closeOnboarding();
    selectTab("practice");
    setSampleOpen(true);
  }

  // App-wide keyboard shortcuts: 1-7 switch tabs (and move focus into the
  // main pane so arrow/scroll keys land there), "?" toggles the cheat
  // sheet. Lowest priority tier — anything typed into an input, or any
  // modifier combo, is left alone so browser/OS shortcuts and view-level
  // handlers (e.g. Ctrl+Enter to submit) still work; a view or modal
  // registered at a higher priority runs first regardless.
  const [showKbdHelp, setShowKbdHelp] = useState(false);
  useShortcuts(SHORTCUT_PRIORITY.app, (e) => {
    if (isEditableTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (/^[1-9]$/.test(e.key)) {
      const next = TAB_ORDER[Number(e.key) - 1];
      if (next) {
        selectTab(next);
        mainRef.current?.focus();
        return true;
      }
    }
    if (e.key === "?") {
      setShowKbdHelp((v) => !v);
      return true;
    }
    return false;
  });

  return (
    <div class="app-shell">
      <header class="app-header" ref={headerRef} inert={assistantModal}>
        <div class="app-header-brand">
          <Languages size={20} />
          <span>TC Lingo</span>
        </div>
        <nav class="app-tabs">
          {TABS.map(({ id, labelKey, icon: Icon }) => (
            <button
              key={id}
              class={`app-tab${tab === id ? " app-tab-active" : ""}`}
              aria-label={t(labelKey)}
              onClick={() => selectTab(id)}
            >
              <Icon size={16} />
              <span>{t(labelKey)}</span>
            </button>
          ))}
        </nav>
        <div class="app-header-links">
          {settings.targetLanguages.length > 1 && (
            <div class="language-switcher">
              {settings.targetLanguages.map((lang) => (
                <button
                  key={lang}
                  type="button"
                  class={`language-switcher-chip${lang === settings.activeLanguage ? " active" : ""}`}
                  onClick={() => {
                    setActiveLanguage(lang);
                    setSettings(loadSettings());
                  }}
                >
                  {languageDisplayName(lang)}
                </button>
              ))}
            </div>
          )}
          <a
            class="theme-toggle"
            href={familyAppUrl("tc-translate")}
            target="_blank"
            rel="noopener noreferrer"
            title={t("app-open-translate")}
            aria-label={t("app-open-translate")}
          >
            <ExternalLink size={16} />
          </a>
          <button
            class="theme-toggle"
            onClick={() => setShowKbdHelp(true)}
            title={t("app-kbd-help-button")}
            aria-label={t("app-kbd-help-button")}
          >
            <Keyboard size={16} />
          </button>
          <button
            class="theme-toggle"
            onClick={toggleTheme}
            title={theme === "light" ? t("app-theme-toggle-dark") : t("app-theme-toggle-light")}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
        </div>
      </header>
      <main class="app-main" ref={mainRef} tabIndex={-1} inert={assistantModal || showOnboarding}>
        <div key={tab} class={paneEnterClass(dir)} style={{ height: "100%" }}>
          {tab === "practice" && <PracticeView
            key={presentationImport}
            presentation={presentation}
            onPresentationChange={setPresentation}
            onOpenAiSettings={() => selectTab("settings", "ai")}
            sampleOpen={sampleOpen}
            sampleCorrectionRef={sampleCorrectionRef}
            showOnboarding={showOnboarding}
          />}
          {tab === "reading" && <ReadingView onOpenCards={() => selectTab("cards")} />}
          {tab === "talk" && <TalkView />}
          {tab === "review" && <ReviewView />}
          {tab === "cards" && <CardsView onOpenBackup={() => selectTab("settings", "sync")} />}
          {tab === "history" && <HistoryView />}
          {tab === "settings" && <SettingsView
            initialTab={initialSettingsTab}
            pendingVaultCode={pendingVaultCode}
            onVaultLinkHandled={() => setPendingVaultCode(null)}
          />}
        </div>
      </main>
      <AssistantChat open={assistantOpen} mobile={mobile} headerRef={headerRef}
        onOpenChange={setAssistantOpen} onOpenSettings={() => selectTab("settings")} />
      {showOnboarding && <Onboarding
        onClose={closeOnboarding}
        onOpenSample={onboarding === "first-run" ? openSample : undefined}
      />}
      {showKbdHelp && <KeyboardHelp onClose={() => setShowKbdHelp(false)} />}
    </div>
  );
}
