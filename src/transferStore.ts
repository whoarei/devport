import { create } from "zustand";
import { isTauri } from "@tauri-apps/api/core";
import { api, errorMessage, isRemoteWorkspaceHost, workspaceRefEquals, type WorkspaceRef } from "./api";
import { dirtyTab, withTab } from "./editorDocument";
import { useAppStore } from "./store";
import { useCommandUiStore } from "./commandUiStore";
import { loadTransferDirectories, rememberTransferDirectory, rememberedDeviceDirectory, type TransferDirectories } from "./transferDirectories";
import { appendEndpoint, otherTransferSide, sameTransferFilename, sameTransferHost, transferActive, transferApi, TRANSFER_SIDES, workspaceTransferPath, type TransferDirectory, type TransferSummary, type TransferPlan, type TransferSide } from "./transferApi";
import type { TransferOptions } from "./environmentState";
import { workspaceSourceRevision } from "./workspaceRun";
import i18n from "./i18n";
import { editorFileSource, editorSourceCurrent } from "./editorSources";
import { INLINE_TRANSFER_NOTICE_MS, loadHiddenTransfers, rememberHiddenTransfers, transferOrigin, type WorkspaceTransferSelection } from "./workspaceTransfers";
import { deviceWorkspaceKey, deviceWorkspaceTarget } from "./deviceWorkspaceStore";

interface BrowserState { endpoint: WorkspaceRef | null; directory: TransferDirectory | null; selected: string[]; loading: boolean; error: string | null; generation: number; sourceRevision: string | null }
type TransferLocation = { type: "local" } | { type: "device"; device_id: string };
const emptyBrowser = (): BrowserState => ({ endpoint: null, directory: null, selected: [], loading: false, error: null, generation: 0, sourceRevision: null });
interface State {
  options: TransferOptions;
  left: BrowserState; right: BrowserState; tasks: TransferSummary[]; error: string | null;
  plan: TransferPlan | null; planning: boolean;
  deviceMutating: boolean;
  registeredIds: string[];
  completionNotices: Record<string, number>;
  planOwner: "panel" | "workspace";
  workspaceTransfer: WorkspaceTransferSelection | null;
  inlinePlanOrigin: WorkspaceTransferSelection | null;
  inlinePlanCurrent: (() => boolean) | null;
  inlineError: { workspace: WorkspaceRef; path: string; message: string } | null;
  inlineNotice: { message: string } | null;
  inlineOrigins: Record<string, WorkspaceTransferSelection>;
  inlineHiddenIds: string[];
  inlineDetailsId: string | null;
  inlineActionError: { id: string; message: string } | null;
  directories: TransferDirectories;
  chooseLocation: (side: TransferSide, location: TransferLocation | null) => Promise<void>;
  resetDeviceRoot: (side: TransferSide, id: string) => Promise<void>;
  restore: () => void;
  register: (id: string) => void;
  browse: (side: TransferSide, endpoint: WorkspaceRef, selection?: string[]) => Promise<void>;
  select: (side: TransferSide, paths: string[]) => void;
  prepare: (side: TransferSide, excludeProjectFiles: boolean, paths?: string[]) => Promise<void>;
  retry: (id: string, owner?: "panel" | "workspace") => Promise<void>;
  requestWorkspaceTransfer: (workspace: WorkspaceRef, path: string, directory: boolean) => Promise<void>;
  clearInlineTransfer: (id: string) => void;
  discard: () => void;
  refresh: () => Promise<void>;
  seed: (workspace?: WorkspaceRef, path?: string) => void;
}

function optionsForLocation(options: TransferOptions, side: TransferSide, location: TransferLocation | null): TransferOptions {
  const id = location?.type === "device" ? location.device_id : undefined;
  if (side === "left") return options.left_device_id === id ? options : { ...options, left_device_id: id };
  const rightLocal = location?.type === "local" ? true : undefined;
  return options.device_id === (id ?? null) && options.right_local === rightLocal
    ? options : { ...options, device_id: id ?? null, right_local: rightLocal };
}

export const useTransferStore = create<State>((set, get) => ({
  options: { device_id: null, hidden: false, exclude: false },
  left: emptyBrowser(), right: emptyBrowser(), tasks: [], error: null, plan: null, planning: false, deviceMutating: false, registeredIds: [], completionNotices: {},
  planOwner: "panel", workspaceTransfer: null, inlinePlanOrigin: null, inlinePlanCurrent: null, inlineError: null, inlineNotice: null, inlineOrigins: {}, inlineHiddenIds: loadHiddenTransfers(), inlineDetailsId: null, inlineActionError: null,
  directories: loadTransferDirectories(),
  register: (id) => set((s) => ({ registeredIds: [...s.registeredIds.filter((old) => old !== id), id].slice(-100),
    inlineOrigins: s.inlinePlanOrigin ? { ...s.inlineOrigins, [id]: s.inlinePlanOrigin } : s.inlineOrigins })),
  browse: async (side, endpoint, selection = []) => {
    const generation = get()[side].generation + 1;
    const sourceRevision = workspaceSourceRevision(endpoint, useAppStore.getState().devices);
    set((s) => ({ options: optionsForLocation(s.options, side, endpoint),
      [side]: { ...emptyBrowser(), endpoint, loading: true, generation, sourceRevision } }));
    try {
      const directory = await transferApi.list(endpoint);
      if (get()[side].generation !== generation) return;
      if (workspaceSourceRevision(endpoint, useAppStore.getState().devices) !== sourceRevision) throw new Error(i18n.t("transfer.directoryChanged"));
      const directories = rememberTransferDirectory(get().directories, directory.endpoint);
      set({ directories, [side]: { endpoint: directory.endpoint, directory, selected: selection.filter((name) => directory.entries.some((entry) => entry.name === name)), loading: false, error: null, generation, sourceRevision } });
    } catch (error) {
      if (get()[side].generation === generation) set({ [side]: { ...get()[side], loading: false, error: errorMessage(error) } });
    }
  },
  chooseLocation: async (side, location) => {
    if (get().deviceMutating) return;
    const { workspace, devices } = useAppStore.getState();
    if (location?.type === "local") {
      const dir = get().directories.local ?? (workspace?.type === "local" ? workspace.dir : null);
      if (dir) return get().browse(side, { type: "local", dir });
    } else if (location?.type === "device") {
      const id = location.device_id;
      const device = devices.find((d) => d.id === id && isRemoteWorkspaceHost(d));
      if (device) return get().browse(side, { type: "device", device_id: device.id,
        path: rememberedDeviceDirectory(get().directories, device.id) ?? device.workspace_root });
      location = null;
    }
    set((s) => ({ options: optionsForLocation(s.options, side, location),
      [side]: { ...emptyBrowser(), generation: s[side].generation + 1 } }));
  },
  resetDeviceRoot: async (side, id) => {
    if (get().deviceMutating || get()[side].loading) return;
    const device = useAppStore.getState().devices.find((d) => d.id === id && isRemoteWorkspaceHost(d));
    if (device?.workspace_root.trim()) await get().browse(side, { type: "device", device_id: id, path: device.workspace_root });
  },
  restore: () => {
    const { workspace, devices, selectedDeviceId } = useAppStore.getState();
    const { left, right, options, directories } = get();
    const hosts = devices.filter(isRemoteWorkspaceHost);
    const local = directories.local ?? (workspace?.type === "local" ? workspace.dir : null);
    const workspaceDevice = workspace?.type === "device" ? workspace.device_id : null;
    for (const side of TRANSFER_SIDES) {
      const pane = side === "left" ? left : right;
      if (pane.endpoint || pane.generation !== 0) continue;
      const id = side === "left" ? options.left_device_id : options.device_id;
      const preferred = hosts.find((d) => d.id === id);
      const device = side === "left" ? preferred : options.right_local ? undefined
        : preferred ?? hosts.find((d) => d.id === workspaceDevice) ?? hosts.find((d) => d.id === selectedDeviceId) ?? hosts[0];
      if (device) {
        const path = rememberedDeviceDirectory(directories, device.id)
          ?? (workspace?.type === "device" && workspace.device_id === device.id ? workspace.path : device.workspace_root);
        void get().browse(side, { type: "device", device_id: device.id, path });
      } else if (side === "left" || options.right_local) {
        if (local) void get().browse(side, { type: "local", dir: local });
        else if (side === "left" && id) set((s) => ({ options: optionsForLocation(s.options, side, { type: "local" }) }));
      }
    }
  },
  select: (side, selected) => set({ [side]: { ...get()[side], selected } }),
  prepare: async (side, excludeProjectFiles, paths) => {
    const state = get();
    if (state.planning || state.plan || state.deviceMutating) return;
    const source = state[side], target = state[otherTransferSide(side)];
    const selected = (paths ?? source.selected).slice();
    if (source.loading || target.loading || !source.directory || !target.directory || !selected.length) return;
    const from = source.directory.endpoint, to = target.directory.endpoint;
    if (sameTransferHost(from, to)) { set({ error: i18n.t("transfer.distinctLocations") }); return; }
    const devices = useAppStore.getState().devices;
    if (source.sourceRevision !== workspaceSourceRevision(from, devices) || target.sourceRevision !== workspaceSourceRevision(to, devices)) {
      set({ error: i18n.t("transfer.directoryChanged") }); return;
    }
    await prepareTransfer(from, to, selected, excludeProjectFiles, "panel", null);
  },
  requestWorkspaceTransfer: async (workspace, path, directory) => {
    if (get().planning || get().plan || get().deviceMutating || get().workspaceTransfer || !path) return;
    const app = useAppStore.getState(), peer = deviceWorkspaceTarget.getState();
    const target = workspaceTransferTarget(workspace);
    if (!target) {
      const device = app.devices.find((device) => device.id === app.selectedDeviceId && ["ssh", "wsl"].includes(device.transport));
      const message = !device ? i18n.t("transfer.selectDeviceFirst") : app.workspace?.type !== "local"
        ? i18n.t("transfer.openLocalWorkspaceFirst") : i18n.t("transfer.deviceWorkspaceNotOpen");
      set({ inlineNotice: { message } });
      return;
    }
    const selection = { workspace, path, directory, revision: workspaceSourceRevision(workspace, app.devices) };
    const current = () => workspaceRefEquals(app.workspace, useAppStore.getState().workspace)
      && peer.key === deviceWorkspaceTarget.getState().key && peer.generation === deviceWorkspaceTarget.getState().generation
      && workspaceRefEquals(peer.root, deviceWorkspaceTarget.getState().root)
      && workspaceRefEquals(target, workspaceTransferTarget(workspace));
    set({ workspaceTransfer: selection, inlineError: null, inlineNotice: null, error: null, planOwner: "workspace" });
    try { await prepareTransfer(workspace, target, [path], get().options.exclude, "workspace", selection, current); }
    finally { if (get().workspaceTransfer === selection) set({ workspaceTransfer: null }); }
  },
  clearInlineTransfer: (id) => {
    const task = get().tasks.find((task) => task.id === id);
    if (!task || transferActive(task.state)) return;
    const ids = [...get().inlineHiddenIds.filter((old) => old !== id), id].slice(-100);
    rememberHiddenTransfers(ids);
    set({ inlineHiddenIds: ids, inlineDetailsId: get().inlineDetailsId === id ? null : get().inlineDetailsId });
  },
  discard: () => { const plan = get().plan; set({ plan: null, inlinePlanOrigin: null, inlinePlanCurrent: null }); if (plan) void transferApi.discard(plan.id).catch(() => {}); },
  retry: async (id, owner = "panel") => {
    if (get().planning || get().plan || get().deviceMutating) return;
    const task = get().tasks.find((task) => task.id === id);
    set({ planning: true, error: null, inlineError: null, inlineNotice: null, planOwner: owner, inlineDetailsId: null, inlineActionError: null, inlinePlanCurrent: null });
    try {
      const plan = await transferApi.retry(id);
      const origin = owner === "workspace" && task ? transferOrigin(task, get().tasks, get().inlineOrigins) : null;
      if (owner === "workspace" && !plan.conflicts) await startWorkspaceTransfer(plan, origin);
      else set({ plan, inlinePlanOrigin: origin });
    }
    catch (error) { set({ error: errorMessage(error), ...(owner === "workspace" ? { inlineDetailsId: id, inlineActionError: { id, message: errorMessage(error) } } : {}) }); }
    finally { set({ planning: false }); }
  },
  refresh: async () => {
    const before = get().tasks;
    const tasks = await transferApi.snapshot();
    const previous = get().tasks;
    const merged = tasks.map((task) => {
      const existing = previous.find((old) => old.id === task.id);
      return existing && existing.sequence > task.sequence ? existing : task;
    });
    merged.push(...previous.filter((task) => !tasks.some((old) => old.id === task.id) && before.find((old) => old.id === task.id)?.sequence !== task.sequence));
    const now = Date.now();
    const notices = Object.fromEntries(Object.entries(get().completionNotices).filter(([id, until]) => until > now && merged.some((task) => task.id === id)));
    for (const task of merged) {
      const old = previous.find((item) => item.id === task.id);
      if (task.state === "completed" && ((old && transferActive(old.state)) || (!old && get().registeredIds.includes(task.id)))) notices[task.id] ??= now + INLINE_TRANSFER_NOTICE_MS;
    }
    set({ tasks: merged, completionNotices: notices, inlineOrigins: Object.fromEntries(Object.entries(get().inlineOrigins)
      .filter(([id]) => merged.some((task) => task.id === id) || get().registeredIds.includes(id))) });
    for (const task of merged) {
      if (transferActive(task.state)) continue;
      const old = previous.find((t) => t.id === task.id);
      if ((!old || !transferActive(old.state)) && !get().registeredIds.includes(task.id)) continue;
      for (const side of TRANSFER_SIDES) {
        const browser = get()[side];
        if (browser.endpoint && workspaceRefEquals(browser.endpoint, task.target)) void get().browse(side, browser.endpoint);
      }
      await refreshWorkspaceAfterTransfer(task);
      set((s) => ({ registeredIds: s.registeredIds.filter((id) => id !== task.id) }));
    }
  },
  seed: (workspace, path) => {
    if (workspace) {
      const preferred = workspace.type === "local" ? "left" : "right";
      const side = ([preferred, otherTransferSide(preferred)] as const).find((side) => {
        const endpoint = get()[side].endpoint;
        return endpoint && sameTransferHost(endpoint, workspace);
      }) ?? preferred;
      const slash = path?.lastIndexOf("/") ?? -1;
      const parent = slash >= 0 ? path!.slice(0, slash) : "";
      const selection = path ? [path.slice(slash + 1)] : [];
      const endpoint = parent ? parent.split("/").reduce(appendEndpoint, workspace) : workspace;
      void get().browse(side, endpoint, selection);
    }
    // Set the explicit source before mounting the panel can restore remembered directories.
    revealTransferPanel();
    get().restore();
  },
}));

/** Direct transfers use the two resolved workspaces, independently of transfer-panel preferences. */
export function workspaceTransferTarget(source: WorkspaceRef): WorkspaceRef | null {
  const app = useAppStore.getState(), peer = deviceWorkspaceTarget.getState();
  if (app.workspace?.type !== "local" || !app.layout.sidebarVisible || !app.layout.panelVisible.deviceWorkspace || app.layout.panelCollapsed.deviceWorkspace
      || !peer.ready || peer.root?.type !== "device"
      || peer.key !== deviceWorkspaceKey(app.devices.find((device) => device.id === app.selectedDeviceId))) return null;
  return workspaceRefEquals(source, app.workspace) ? peer.root : workspaceRefEquals(source, peer.root) ? app.workspace : null;
}

export function transferProtectedPaths(target: WorkspaceRef): string[] {
  const app = useAppStore.getState();
  return app.openTabs.map((tab) => {
    const origin = editorFileSource(tab, app.workspace);
    return origin ? workspaceTransferPath(origin.workspace, origin.path, target) : null;
  }).filter((path): path is string => path !== null);
}

async function startWorkspaceTransfer(plan: TransferPlan, origin: WorkspaceTransferSelection | null) {
  // Rust rechecks target attributes if a conflicting file appears after preflight.
  useTransferStore.setState({ inlinePlanOrigin: origin });
  try {
    const id = await transferApi.start(plan.id, "skip", false);
    useTransferStore.getState().register(id);
  } catch (error) {
    await transferApi.discard(plan.id).catch(() => {});
    throw error;
  } finally { useTransferStore.setState({ inlinePlanOrigin: null }); }
  // Snapshot failure must not turn a successful submission into a duplicate retry.
  await useTransferStore.getState().refresh().catch((error) => {
    useTransferStore.setState({ error: errorMessage(error) });
  });
}

/** Both entry points use identical unsaved-file and overwrite protection with frozen endpoints. */
async function prepareTransfer(source: WorkspaceRef, target: WorkspaceRef, paths: string[], exclude: boolean, owner: "panel" | "workspace", selection: WorkspaceTransferSelection | null, targetsCurrent: () => boolean = () => true) {
  const store = useTransferStore.getState();
  if (store.planning || store.plan || store.deviceMutating) return;
  const sourceRevision = workspaceSourceRevision(source, useAppStore.getState().devices);
  const targetRevision = workspaceSourceRevision(target, useAppStore.getState().devices);
  const current = () => sourceRevision === workspaceSourceRevision(source, useAppStore.getState().devices)
    && targetRevision === workspaceSourceRevision(target, useAppStore.getState().devices)
    && (!selection || useTransferStore.getState().workspaceTransfer === selection) && targetsCurrent();
  useTransferStore.setState({ planning: true, error: null, planOwner: owner, inlinePlanOrigin: null, inlinePlanCurrent: null });
  try {
    const editor = useAppStore.getState();
    const selectedDirty = editor.openTabs.some((tab) => {
      const origin = editorFileSource(tab, editor.workspace);
      const path = origin ? workspaceTransferPath(origin.workspace, origin.path, source) : null;
      return dirtyTab(tab) && path !== null && paths.some((entry) => path === entry || path.startsWith(`${entry}/`));
    });
    if (selectedDirty && !await editor.confirmAllUnsaved()) return;
    if (!current()) throw new Error(i18n.t("transfer.directoryChanged"));
    const protectedPaths = transferProtectedPaths(target);
    const plan = await transferApi.plan({ source, target, paths, exclude_project_files: exclude, protected_paths: protectedPaths });
    if (!current()) {
      await transferApi.discard(plan.id).catch(() => {});
      throw new Error(i18n.t("transfer.directoryChanged"));
    }
    if (owner === "workspace" && !plan.conflicts) await startWorkspaceTransfer(plan, selection);
    else useTransferStore.setState({ plan, inlinePlanOrigin: selection, inlinePlanCurrent: owner === "workspace" ? () => sourceRevision === workspaceSourceRevision(source, useAppStore.getState().devices)
      && targetRevision === workspaceSourceRevision(target, useAppStore.getState().devices) && targetsCurrent() : null });
  } catch (error) {
    useTransferStore.setState({ error: errorMessage(error), ...(selection ? { inlineError: { workspace: selection.workspace, path: selection.path, message: errorMessage(error) } } : {}) });
  }
  finally { useTransferStore.setState({ planning: false }); }
}

export function revealTransferPanel() {
  useCommandUiStore.setState({ forwarding: false });
  const state = useAppStore.getState();
  state.setLayout({ panelVisible: { ...state.layout.panelVisible, transfer: true }, panelCollapsed: { ...state.layout.panelCollapsed, transfer: false } });
}

async function refreshWorkspaceAfterTransfer(task: TransferSummary) {
  const state = useAppStore.getState();
  const workspace = state.workspace;
  const sameWorkspaceHost = workspace && sameTransferHost(workspace, task.target);
  const matches = state.openTabs.map((tab) => { const origin = editorFileSource(tab, workspace); return { tab, origin, path: origin ? workspaceTransferPath(origin.workspace, origin.path, task.target) : null }; }).filter((item) => item.origin && item.path !== null);
  if (!sameWorkspaceHost && !matches.length) return;
  const detail = await transferApi.task(task.id);
  for (const { tab, origin, path } of matches) {
    if (path === null || !detail.items.some((item) => item.state === "completed" && item.target_path !== null && sameTransferFilename(item.target_path, path, task.target))) continue;
    const document = await (tab.source && editorSourceCurrent(origin!, useAppStore.getState().devices)
      ? api.readDeviceEditorFile(origin!.workspace, origin!.path, origin!.device_revision)
      : tab.source ? Promise.resolve(null) : api.readWorkspaceFile(origin!.workspace, origin!.path)).catch(() => null);
    const current = useAppStore.getState();
    if ((!tab.source && !workspaceRefEquals(current.workspace, workspace)) || !current.openTabs.some((file) => file.name === tab.name && file.generation === tab.generation)) continue;
    useAppStore.setState((s) => ({ openTabs: withTab(s.openTabs, tab.name, (current) => {
      if (!document || dirtyTab(current)) return { ...current, conflict: true };
      return { ...current, fileContent: document.content, savedContent: document.content, revision: document.revision, eol: document.eol, bom: document.bom, conflict: false, generation: current.generation + 1 };
    }) }));
  }
  if (sameWorkspaceHost && workspaceRefEquals(useAppStore.getState().workspace, workspace)) {
    const dirs = Object.keys(useAppStore.getState().workspaceTree);
    for (const dir of dirs) void useAppStore.getState().loadWorkspaceDir(dir);
  }
}

/** One snapshot at a time; owned by App, so hiding the panel never stops tasks. */
export function pollTransfers() {
  if (!isTauri()) return () => {};
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    try { await useTransferStore.getState().refresh(); }
    catch (error) { if (!disposed) useTransferStore.setState({ error: errorMessage(error) }); }
    if (!disposed) timer = setTimeout(poll, useTransferStore.getState().tasks.some((t) => transferActive(t.state)) ? 500 : 2000);
  };
  void poll();
  return () => { disposed = true; clearTimeout(timer); };
}
