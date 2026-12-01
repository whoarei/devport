import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ACCENT_PRESET_IDS, accentSwatch, isAccentPreset } from "../accentPalette";
import { useThemeStore } from "../theme";
import { AccentDialog } from "./AccentDialog";
import { Icon } from "./Icon";
import "./AppearanceControl.css";

const modes = [
  { value: "system", label: "appearance.system", icon: "monitor" },
  { value: "light", label: "menu.lightTheme", icon: "sun" },
  { value: "dark", label: "menu.darkTheme", icon: "moon" },
] as const;

export function AppearanceControl() {
  const { t } = useTranslation();
  const preference = useThemeStore(state => state.preference);
  const theme = useThemeStore(state => state.theme);
  const accent = useThemeStore(state => state.accent);
  const setPreference = useThemeStore(state => state.setPreference);
  const setAccent = useThemeStore(state => state.setAccent);
  const [panel, setPanel] = useState<"appearance" | "custom" | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const open = panel === "appearance";

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setPanel(null);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  const close = () => {
    setPanel(null);
    trigger.current?.focus();
  };

  return <>
    <div className="appearance-control" ref={container}
      onBlur={event => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPanel(null);
      }}
      onKeyDown={event => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          close();
        }
      }}>
      <button ref={trigger} type="button" className={`titlebar-button${open ? " active" : ""}`}
        aria-label={t("appearance.title")} title={t("appearance.title")} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={() => setPanel(open ? null : "appearance")}>
        <Icon name="palette" width="18" height="18" />
      </button>
      {open && <section id={id} className="appearance-panel" aria-label={t("appearance.title")}>
        <span id={`${id}-theme`}>{t("menu.theme")}</span>
        <div className="appearance-modes" role="radiogroup" aria-labelledby={`${id}-theme`}>
          {modes.map(({ value, label, icon }) => (
            <label className="appearance-mode" key={value}>
              <input type="radio" className="sr-only" name={`${id}-mode`} value={value} checked={preference === value}
                aria-label={value === "system" ? t("menu.followSystem") : undefined} onChange={() => setPreference(value)} />
              <span><Icon name={icon} />{t(label)}</span>
            </label>
          ))}
        </div>
        <span id={`${id}-colors`}>{t("appearance.colors")}</span>
        <div className="appearance-colors" role="group" aria-labelledby={`${id}-colors`}>
          <div className="appearance-swatches" role="radiogroup" aria-label={t("accent.presets")}>
            {ACCENT_PRESET_IDS.map(preset => (
              <label className="appearance-swatch" key={preset} title={t(`accent.${preset}`)}>
                <input type="radio" className="sr-only" name={`${id}-accent`} value={preset} checked={accent === preset}
                  aria-label={t(`accent.${preset}`)} onChange={() => setAccent(preset)} />
                <span className={preset === "default" ? "appearance-default" : undefined}
                  style={{ backgroundColor: accentSwatch(theme, preset) }} />
              </label>
            ))}
          </div>
          <button type="button" className={`appearance-custom${isAccentPreset(accent) ? "" : " appearance-custom-selected"}`}
            aria-label={t("accent.custom")} title={t("accent.custom")} aria-haspopup="dialog" onClick={() => setPanel("custom")}>
            <Icon name="plus" />
          </button>
        </div>
      </section>}
    </div>
    {panel === "custom" && <AccentDialog customOnly onClose={close} />}
  </>;
}
