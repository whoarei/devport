import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "./api";
import { useAppStore } from "./store";
import { transferActive, transferApi } from "./transferApi";
import i18n from "./i18n";
import { flushWorkEnvironment } from "./workEnvironment";

function quitError(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    switch (error.code) {
      case "busy": return i18n.t("app.quitBusy");
      case "activity_changed": return i18n.t("app.quitChanged");
      case "stop_timeout": return i18n.t("app.quitStopTimeout");
    }
    if ("detail" in error) return String(error.detail);
  }
  return errorMessage(error);
}

/** The menu and tray share this flow. Closing the window with X only hides it. */
export async function requestQuit(): Promise<void> {
  const state = useAppStore.getState();
  if (state.quitPhase || state.loading || state.saving || state.starting || state.guarding || state.updating || state.workspaceMutating) return;
  useAppStore.setState({ quitPhase: "reviewing" });
  let destroyed = false;
  try {
    const appWindow = getCurrentWindow();
    try {
      await appWindow.show();
      await appWindow.unminimize();
      await appWindow.setFocus();
    } catch { /* A window manager may deny focus even though the window is visible. */ }
    if (!await state.confirmAllUnsaved()) return;
    const [runs, transfers] = await Promise.all([api.listRunningRuns(), transferApi.snapshot()]);
    if (runs.length) {
      const tasks = runs.map((run) => `• ${run.label} (${run.device_name})`).join("\n");
      if (!await ask(i18n.t("app.quitRuns", { tasks }), {
        title: i18n.t("menu.quit"), kind: "warning", okLabel: i18n.t("app.stopAndQuit"), cancelLabel: i18n.t("app.returnToApp"),
      })) return;
    }
    const transferIds = transfers.filter((task) => transferActive(task.state)).map((task) => task.id);
    if (transferIds.length && !await ask(i18n.t("transfer.quitConfirm"), {
      title: i18n.t("transfer.title"), kind: "warning", okLabel: i18n.t("transfer.cancelAndQuit"), cancelLabel: i18n.t("transfer.wait"),
    })) return;
    useAppStore.setState({ quitPhase: "closing" });
    await flushWorkEnvironment();
    await api.quitApplication(runs.map((run) => run.run_id), transferIds);
    destroyed = true;
  } catch (error) {
    const reason = quitError(error);
    useAppStore.setState({ editorError: reason });
    await message(reason, { title: i18n.t("menu.quit"), kind: "error" }).catch(() => {});
  } finally {
    if (!destroyed) useAppStore.setState((s) => ({
      quitPhase: null, openTabs: s.openTabs.map((tab) => tab.discardRecovery ? { ...tab, discardRecovery: false } : tab),
    }));
  }
}
