import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { isTauri } from "@tauri-apps/api/core";
import { errorMessage } from "../api";
import { isAutostartEnabled, setAutostartEnabled } from "../autostart";
import { useCommandUiStore } from "../commandUiStore";
import { loadLanguagePreference, setLanguage, type LanguagePreference } from "../i18n/language";
import { useTerminalStore } from "../terminalStore";
import { useTitlebarPreferences } from "../titlebarPreferences";
import { AppearanceControl } from "./AppearanceControl";
import { Icon } from "./Icon";
import "./SettingsControl.css";

export interface SettingsActions {
  onAbout: () => void;
  onCheckUpdate: () => void;
}

export function SettingsControl(actions: SettingsActions) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" title={t("menu.settings")} aria-label={t("menu.settings")} aria-haspopup="dialog"
      onClick={() => setOpen(true)}><Icon name="settings" /></button>
    {open && createPortal(<SettingsDialog {...actions} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function SettingsDialog({ onClose, onAbout, onCheckUpdate }: SettingsActions & { onClose: () => void }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [language, setLanguagePreference] = useState(loadLanguagePreference);
  const { pathDisplay, setPathDisplay } = useTitlebarPreferences();
  const order = useTerminalStore(state => state.tabCycleOrder);
  const copyOnCtrlC = useTerminalStore(state => state.copyOnCtrlC);
  const pasteOnCtrlV = useTerminalStore(state => state.pasteOnCtrlV);
  const copyOnSelect = useTerminalStore(state => state.copyOnSelect);
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    void isAutostartEnabled().then(enabled => { if (active) setAutostart(enabled); })
      .catch(reason => { if (active) setError(errorMessage(reason)); })
      .finally(() => { if (active) setAutostartBusy(false); });
    return () => { active = false; };
  }, []);

  const changeAutostart = async (enabled: boolean) => {
    setAutostartBusy(true);
    setError("");
    try {
      await setAutostartEnabled(enabled);
      setAutostart(enabled);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setAutostartBusy(false); }
  };

  return <dialog ref={dialog} className="app-settings" aria-labelledby="app-settings-title"
    onClose={event => { if (event.target === dialog.current) onClose(); }}>
    <header>
      <h2 id="app-settings-title">{t("menu.settings")}</h2>
      <button type="button" className="settings-close" aria-label={t("workspace.close")} onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </header>
    <div className="settings-body">
      <section aria-label={t("menu.general")}>
        <h3>{t("menu.general")}</h3>
        <label className="settings-row">{t("menu.language")}
          <select value={language} onChange={event => {
            const next = event.target.value as LanguagePreference;
            setLanguagePreference(next);
            setLanguage(next);
          }}>
            <option value="system">{t("menu.followSystem")}</option><option value="zh" lang="zh">中文</option><option value="en" lang="en">English</option>
          </select>
        </label>
        <label className="settings-row">{t("menu.titlebarPathDisplay")}
          <select value={pathDisplay} onChange={event => setPathDisplay(event.target.value === "full" ? "full" : "short")}>
            <option value="short">{t("menu.shortPath")}</option><option value="full">{t("menu.fullPath")}</option>
          </select>
        </label>
        <label className="settings-row">{t("menu.tabCycleOrder")}
          <select value={order} onChange={event => useTerminalStore.getState().setTabCycleOrder(event.target.value === "mru" ? "mru" : "sequential")}>
            <option value="sequential">{t("menu.tabCycleSequential")}</option><option value="mru">{t("menu.tabCycleMru")}</option>
          </select>
        </label>
        <label className="settings-check"><input type="checkbox" checked={autostart} disabled={!isTauri() || autostartBusy}
          onChange={event => void changeAutostart(event.target.checked)} />{t("menu.autostart")}</label>
        {error && <p role="alert">{t("menu.autostartFailed", { message: error })}</p>}
      </section>
      <section aria-labelledby="settings-appearance"><h3 id="settings-appearance">{t("appearance.title")}</h3>
        <AppearanceControl />
      </section>
      <section aria-labelledby="settings-terminal"><h3 id="settings-terminal">{t("menu.terminalSettings")}</h3>
        <label className="settings-check" title={t("menu.copyOnCtrlCHint")}><input type="checkbox" checked={copyOnCtrlC}
          onChange={event => useTerminalStore.getState().setCopyOnCtrlC(event.target.checked)} />{t("menu.copyOnCtrlC")}</label>
        <label className="settings-check" title={t("menu.pasteOnCtrlVHint")}><input type="checkbox" checked={pasteOnCtrlV}
          onChange={event => useTerminalStore.getState().setPasteOnCtrlV(event.target.checked)} />{t("menu.pasteOnCtrlV")}</label>
        <label className="settings-check" title={t("menu.copyOnSelectHint")}><input type="checkbox" checked={copyOnSelect}
          onChange={event => useTerminalStore.getState().setCopyOnSelect(event.target.checked)} />{t("menu.copyOnSelect")}</label>
      </section>
      <section aria-labelledby="settings-help"><h3 id="settings-help">{t("menu.help")}</h3>
        <div className="settings-actions">
          <button type="button" onClick={() => useCommandUiStore.setState({ shortcutsOpen: true })}>{t("shortcuts.title")}</button>
          <button type="button" disabled={!isTauri()} onClick={onCheckUpdate}>{t("menu.checkUpdate")}</button>
          <button type="button" onClick={onAbout}>{t("menu.about")}</button>
        </div>
      </section>
    </div>
  </dialog>;
}
