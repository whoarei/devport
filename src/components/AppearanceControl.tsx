import { useId, useState } from "react";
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
  const [customOpen, setCustomOpen] = useState(false);
  const id = useId();

  return <>
    <div className="appearance-panel">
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
          aria-label={t("accent.custom")} title={t("accent.custom")} aria-haspopup="dialog" onClick={() => setCustomOpen(true)}>
          <Icon name="plus" />
        </button>
      </div>
    </div>
    {customOpen && <AccentDialog customOnly onClose={() => setCustomOpen(false)} />}
  </>;
}
