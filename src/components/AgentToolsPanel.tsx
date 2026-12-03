import { useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { agentToolsErrorKey } from "../lib/requestError";

export interface AgentToolsPanelProps {
  status: "unpaired" | "connecting" | "connected" | "error";
  fingerprint?: string;
  unavailable?: boolean;
  tools: Array<{ name: string; title: string; readOnly: boolean }>;
  onPair(code: string): Promise<void>;
  onUnpair(): Promise<void>;
}

export function AgentToolsPanel({ status, fingerprint, unavailable, tools, onPair, onUnpair }: AgentToolsPanelProps) {
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const busy = useRef(false);
  const disabled = unavailable || pending || status === "connecting";

  async function run(action: () => Promise<void>) {
    if (busy.current || status === "connecting") return;
    busy.current = true;
    setPending(true);
    setActionError("");
    try {
      await action();
      setCode("");
    } catch (err) {
      setActionError(agentToolsErrorKey(err));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const error = unavailable ? "agent-tools-unavailable"
    : actionError || (status === "error" ? "agent-tools-reconnect-error" : "");

  return <section class="card-panel agent-tools-panel">
    <h2>{t("agent-tools-heading")}</h2>
    <p class="hint-text">{t("agent-tools-shared")}</p>
    <p class="hint-text">{t("agent-tools-write-confirm")}</p>
    <p role="status" class={status === "connected" ? "status-ok" : status === "error" ? "status-warn" : "hint-text"}>
      {t("agent-tools-status", { status: t(`agent-tools-${status}`) })}
    </p>
    {fingerprint && <p class="hint-text agent-tool-summary">{t("agent-tools-fingerprint", { fingerprint })}</p>}
    {error && <p role="alert" class="error-text">{t(error)}</p>}
    {status !== "connected" && <form class="field-grid" onSubmit={(event) => {
      event.preventDefault();
      if (code.trim() && !disabled) void run(() => onPair(code.trim()));
    }}>
      <label>{t("agent-tools-code")}
        <input type="text" value={code} onInput={(event) => setCode(event.currentTarget.value)} disabled={disabled} autocomplete="off" spellcheck={false} />
      </label>
      <div class="button-row"><button type="submit" class="primary-button" disabled={disabled || !code.trim()}>{t("agent-tools-pair")}</button></div>
    </form>}
    {(status === "connected" || status === "error" && fingerprint) && <div class="button-row">
      <button type="button" disabled={disabled} onClick={() => void run(onUnpair)}>{t("agent-tools-unpair")}</button>
    </div>}
    <h3 class="settings-subheading">{t("agent-tools-list")}</h3>
    <ul class="agent-tools-list">
      {tools.map((tool) => <li key={tool.name}>
        <span>{tool.title} <code class="hint-text">{tool.name}</code></span>
        <span class={tool.readOnly ? "hint-text" : "source-badge"}>{t(tool.readOnly ? "agent-tools-read" : "agent-tools-write")}</span>
      </li>)}
    </ul>
  </section>;
}
