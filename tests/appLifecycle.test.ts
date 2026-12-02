import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { api, type RunStatus } from "../src/api";
import { requestQuit } from "../src/appLifecycle";
import i18n from "../src/i18n";
import { useAppStore } from "../src/store";
import { transferApi } from "../src/transferApi";

test.before(async () => { await i18n.changeLanguage("zh"); });
test.beforeEach(() => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  mockWindows("main");
  useAppStore.setState({ quitPhase: null, editorError: null, openTabs: [] });
});
test.afterEach(() => { clearMocks(); Reflect.deleteProperty(globalThis, "window"); });

const run: RunStatus = {
  run_id: "one", label: "build.py", device_name: "build-host", state: "running",
  exit_code: null, error: null, started_at: "", ended_at: null,
};

test("quit reviews backend runs before stopping anything and returning leaves work alone", async (t) => {
  t.mock.method(api, "listRunningRuns", async () => [run]);
  t.mock.method(transferApi, "snapshot", async () => []);
  const quit = t.mock.method(api, "quitApplication", async () => {});
  let prompt = "";
  mockIPC((command, args) => {
    if (command === "plugin:dialog|message") {
      prompt = String((args as { message: string }).message);
      return i18n.t("app.returnToApp");
    }
  });
  await requestQuit();
  assert.match(prompt, /build\.py.*build-host/);
  assert.equal(quit.mock.callCount(), 0);
  assert.equal(useAppStore.getState().quitPhase, null);
});

test("the backend receives only approved task IDs after both confirmations", async (t) => {
  t.mock.method(api, "listRunningRuns", async () => [run]);
  t.mock.method(transferApi, "snapshot", async () => [{ id: "copy", state: "transferring" }, { id: "old", state: "completed" }]);
  const reviewed: string[] = [];
  let approveTransfer = false;
  mockIPC((command, args) => {
    if (command !== "plugin:dialog|message") return;
    const text = String((args as { message: string }).message);
    reviewed.push(text);
    if (text.includes(run.label)) return i18n.t("app.stopAndQuit");
    return approveTransfer ? i18n.t("transfer.cancelAndQuit") : i18n.t("transfer.wait");
  });
  const quit = t.mock.method(api, "quitApplication", async () => {
    assert.equal(useAppStore.getState().quitPhase, "closing");
  });
  await requestQuit();
  assert.equal(quit.mock.callCount(), 0);
  assert.equal(useAppStore.getState().quitPhase, null);
  approveTransfer = true;
  await requestQuit();
  assert.equal(reviewed.length, 4);
  assert.deepEqual(quit.mock.calls[0].arguments, [["one"], ["copy"]]);
});

test("an activity change or stop timeout keeps the app open and allows retry", async (t) => {
  mockIPC(() => "Ok");
  t.mock.method(api, "listRunningRuns", async () => []);
  t.mock.method(transferApi, "snapshot", async () => []);
  let code = "activity_changed";
  t.mock.method(api, "quitApplication", async () => { throw { code }; });
  for (const [fault, message] of [["activity_changed", "app.quitChanged"], ["stop_timeout", "app.quitStopTimeout"]]) {
    code = fault;
    await requestQuit();
    assert.equal(useAppStore.getState().editorError, i18n.t(message));
    assert.equal(useAppStore.getState().quitPhase, null);
  }
});
