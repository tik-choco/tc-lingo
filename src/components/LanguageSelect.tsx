// Searchable single-select language picker (button trigger + a filterable
// dropdown menu), replacing free-text language inputs across Settings /
// Onboarding / Practice. Self-contained (owns its own open/search state) so
// several instances can sit on one screen — e.g. one per already-added
// target language plus an "add a language" instance. Modeled on
// tc-translate's components/LanguageSelect.tsx, simplified since this app's
// UI has no locale switching (labels are always Japanese, see lib/languages).
import { ChevronDown, Search } from "lucide-preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { languageDisplayName, languageOptionLabel, languageOptions } from "../lib/languages";
import { t } from "../i18n";

export interface LanguageSelectProps {
  value: string;
  onChange: (language: string) => void;
  /** Languages to hide from the list — e.g. ones already added elsewhere. */
  exclude?: string[];
  placeholder?: string;
  ariaLabel: string;
}

export function LanguageSelect({ value, onChange, exclude, placeholder, ariaLabel }: LanguageSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
  }, [open]);

  const excluded = new Set(exclude ?? []);
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = languageOptions.filter((language) => {
    if (excluded.has(language) && language !== value) return false;
    if (!normalizedQuery) return true;
    return (
      language.toLowerCase().includes(normalizedQuery) || languageDisplayName(language).includes(query.trim())
    );
  });
  const activeLanguage = filtered[Math.min(activeIndex, filtered.length - 1)];
  const activeOptionId = activeLanguage ? `${listboxId}-${encodeURIComponent(activeLanguage)}` : undefined;

  useEffect(() => {
    if (open) activeOptionRef.current?.scrollIntoView({ block: "nearest" });
  }, [open, activeOptionId]);

  function closeAndFocusTrigger() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function select(language: string) {
    onChange(language);
    closeAndFocusTrigger();
  }

  return (
    <div
      class="language-select"
      ref={containerRef}
      onBlur={(event) => {
        if (!containerRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        class={`language-select-trigger${open ? " open" : ""}`}
        onClick={() => {
          setQuery("");
          setActiveIndex(0);
          setOpen(!open);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span>{value ? languageDisplayName(value) : placeholder ?? t("langsel-select-placeholder")}</span>
        <ChevronDown size={16} />
      </button>
      {open && (
        <div class="language-select-menu">
          <div class="language-select-search">
            <Search size={14} />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.isComposing) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAndFocusTrigger();
                } else if (e.key === "Enter" && activeLanguage) {
                  e.preventDefault();
                  select(activeLanguage);
                } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && activeLanguage) {
                  e.preventDefault();
                  const index = filtered.indexOf(activeLanguage);
                  const offset = e.key === "ArrowDown" ? 1 : -1;
                  setActiveIndex(Math.max(0, Math.min(index + offset, filtered.length - 1)));
                }
              }}
              role="combobox"
              aria-expanded={true}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              placeholder={t("langsel-search-placeholder")}
              aria-label={t("langsel-search-aria-label")}
            />
          </div>
          {filtered.length === 0 && (
            <p class="language-select-empty">{t("langsel-empty")}</p>
          )}
          <div class="language-select-options" id={listboxId} role="listbox" aria-label={ariaLabel}>
            {filtered.map((language) => (
              <button
                type="button"
                key={language}
                id={`${listboxId}-${encodeURIComponent(language)}`}
                ref={language === activeLanguage ? activeOptionRef : undefined}
                tabIndex={-1}
                class={`language-select-option${language === value ? " current" : ""}${language === activeLanguage ? " active" : ""}`}
                role="option"
                aria-selected={language === value}
                onClick={() => select(language)}
              >
                {languageOptionLabel(language)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
