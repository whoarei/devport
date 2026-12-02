import { useEffect, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, isRemoteWorkspaceHost, type DeviceProfile, type WorkspaceRef } from "../api";
import { useAppStore, workspaceLabel } from "../store";
import { useTransferStore } from "../transferStore";
import { appendEndpoint, endpointPath, otherTransferSide, sameTransferHost, transferActive, transferBytes, type TransferEntry, type TransferSide } from "../transferApi";
import { deviceFileBlocker, deviceFileContext, deviceFileContextCurrent, mutateDeviceFile, type DeviceFileContext } from "../transferFileActions";
import { workspaceSourceRevision } from "../workspaceRun";
import { uploadBusy } from "../editorDocument";
import type { PanelComponentProps } from "../panels/components";
import { PanelTitle } from "./PanelTitle";
import { TransferPlanDialog } from "./TransferPlanDialog";
import { TransferQueue } from "./TransferQueue";
import { ContextMenu, contextMenuPosition, type MenuEntry, type MenuState } from "./ContextMenu";
import { TransferFileDialog, type TransferFileRequest } from "./TransferFileDialog";
import { DirectoryPathInput } from "./DirectoryPathInput";
import "../fileTransfer.css";
import { FileIcon, Icon } from "./Icon";
import { EmptyState } from "./EmptyState";
import { preserveContentFocus, preserveLayoutFocus } from "../focus";

function parentEndpoint(endpoint: WorkspaceRef): WorkspaceRef {
  const path = endpointPath(endpoint).replace(/[\\/]$/, "");
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  let parent = index <= 0 ? "/" : path.slice(0, index);
  if (/^[a-z]:$/i.test(parent)) parent += "\\";
  return endpoint.type === "local" ? { type: "local", dir: parent } : { ...endpoint, path: parent };
}

function Browser({ side, hidden, exclude }: { side: TransferSide; hidden: boolean; exclude: boolean }) {
  const { t } = useTranslation();
  const browser = useTransferStore((s) => s[side]);
  const target = useTransferStore((s) => s[otherTransferSide(side)]);
  const options = useTransferStore((s) => s.options);
  const planning = useTransferStore((s) => s.planning);
  const plan = useTransferStore((s) => s.plan);
  const deviceMutating = useTransferStore((s) => s.deviceMutating);
  const deviceTransferring = useTransferStore((s) => s.registeredIds.some((id) => !s.tasks.some((task) => task.id === id))
    || s.tasks.some((task) => transferActive(task.state)
      && [task.source, task.target].some((endpoint) => endpoint.type === "device" && browser.endpoint?.type === "device" && endpoint.device_id === browser.endpoint.device_id)));
  const devices = useAppStore((s) => s.devices);
  const appBusy = useAppStore((s) => s.updating || s.saving || s.starting || s.guarding || s.workspaceMutating || uploadBusy(s));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [fileRequest, setFileRequest] = useState<{ context: DeviceFileContext; request: TransferFileRequest } | null>(null);
  const hosts = devices.filter(isRemoteWorkspaceHost);
  const [path, setPath] = useState(browser.endpoint ? endpointPath(browser.endpoint) : "");
  const local = browser.endpoint ? browser.endpoint.type === "local" : side === "left" ? !options.left_device_id : !!options.right_local;
  const deviceId = browser.endpoint?.type === "device" ? browser.endpoint.device_id
    : local ? "" : (side === "left" ? options.left_device_id : options.device_id) ?? "";
  const deviceLabel = (device: DeviceProfile) => `${device.name} · ${device.transport.toUpperCase()}${device.transport === "ssh" ? ` · ${device.host}` : ""}`;
  const selectedDevice = hosts.find((device) => device.id === deviceId);
  const [page, setPage] = useState(0);
  useEffect(() => {
    setPath(browser.endpoint ? endpointPath(browser.endpoint) : "");
    setPage(0);
  }, [browser.endpoint, local, deviceId]);
  const sourceRevision = workspaceSourceRevision(browser.endpoint, devices);
  useEffect(() => {
    setMenu(null);
    if (!useTransferStore.getState().deviceMutating) setFileRequest(null);
  }, [browser.generation, sourceRevision]);
  const browse = (endpoint: WorkspaceRef) => void useTransferStore.getState().browse(side, endpoint);
  const submit = (value = path) => {
    if (browser.loading || !value.trim() || (!local && !selectedDevice)) return;
    browse(local ? { type: "local", dir: value } : { type: "device", device_id: deviceId, path: value });
  };
  const chooseFolder = async () => {
    const generation = browser.generation;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true, multiple: false, title: t("transfer.chooseFolder") });
      const current = useTransferStore.getState();
      if (typeof dir === "string" && current[side].generation === generation && !current.deviceMutating) browse({ type: "local", dir });
    } catch (error) { useTransferStore.setState({ error: errorMessage(error) }); }
  };
  const entries = browser.directory?.entries.filter((e) => hidden || !e.name.startsWith(".")) ?? [];
  const selectable = entries.filter((e) => ["file", "dir"].includes(e.kind));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(entries.length / 100) - 1));
  const sameHost = browser.directory && target.directory && sameTransferHost(browser.directory.endpoint, target.directory.endpoint);
  const unavailable = planning || !!plan || deviceMutating || browser.loading || target.loading || !browser.directory || !target.directory || !!sameHost;
  const fileBlocker = local ? null : deviceFileBlocker(deviceFileContext(side));
  const fileUnavailable = !!fileBlocker || appBusy || deviceMutating || deviceTransferring;
  const selectedEntry = browser.selected.length === 1 ? selectable.find((e) => e.name === browser.selected[0]) : undefined;
  const requestFileAction = (type: TransferFileRequest["type"], entry?: TransferEntry, context = deviceFileContext(side)) => {
    if (!context) return;
    const blocked = deviceFileBlocker(context);
    if (blocked) { useTransferStore.setState({ error: blocked }); return; }
    setFileRequest({ context, request: { endpoint: context.endpoint, type, name: entry?.name, directory: entry?.kind === "dir" } });
  };
  const openFileMenu = (event: MouseEvent, entry?: TransferEntry) => {
    if (local) return;
    event.preventDefault(); event.stopPropagation();
    const context = deviceFileContext(side);
    if (!context) return;
    const disabled = !!deviceFileBlocker(context);
    const open = (type: TransferFileRequest["type"]) => requestFileAction(type, entry, context);
    const entries: MenuEntry[] = entry ? [
      { label: t("workspace.rename"), disabled: disabled || !["file", "dir"].includes(entry.kind), onSelect: () => open("rename") },
      { label: t("workspace.delete"), danger: true, disabled: disabled || !["file", "dir"].includes(entry.kind), onSelect: () => open("delete") },
    ] : [
      { label: t("workspace.newFile"), disabled, onSelect: () => open("create-file") },
      { label: t("workspace.newDir"), disabled, onSelect: () => open("create-dir") },
    ];
    setMenu({ ...contextMenuPosition(event.clientX, event.clientY, entries.length), entries });
  };
  const targetLabel = target.directory ? workspaceLabel(target.directory.endpoint, devices) : "";
  const targetLocal = target.endpoint ? target.endpoint.type === "local" : side === "right" ? !options.left_device_id : !!options.right_local;
  const action = local ? "upload" : targetLocal ? "download" : "copy";
  const actionTitle = (name: string) => sameHost ? t("transfer.distinctLocations")
    : targetLabel ? t(`transfer.${action}To`, { name, path: targetLabel }) : t("transfer.chooseTarget");
  return <div className="transfer-browser">
    <div className="transfer-browser-heading">
      <Icon name={local ? "monitor" : "server"} />
      <select aria-label={t(side === "left" ? "transfer.leftLocation" : "transfer.rightLocation")}
        title={local ? t("transfer.local") : selectedDevice ? deviceLabel(selectedDevice) : t("transfer.selectDevice")}
        value={local ? "local" : selectedDevice ? `device:${deviceId}` : ""} onChange={(event) => {
          const value = event.target.value;
          const device = hosts.find((host) => `device:${host.id}` === value);
          void useTransferStore.getState().chooseLocation(side, value === "local" ? { type: "local" }
            : device ? { type: "device", device_id: device.id } : null);
        }} disabled={deviceMutating}>
        {(side === "right" || !local && !selectedDevice) && <option value="">{t("transfer.selectDevice")}</option>}
        <option value="local">{t("transfer.local")}</option>
        {hosts.map((d) => <option key={d.id} value={`device:${d.id}`}>{deviceLabel(d)}</option>)}
      </select>
    </div>
    <form className="transfer-path" onSubmit={(event) => { event.preventDefault(); if (!deviceMutating) submit(); }}>
      <button type="button" aria-label={t("transfer.up")} title={t("transfer.up")} disabled={!browser.directory || browser.loading || deviceMutating} onMouseDown={preserveContentFocus} onClick={() => browser.endpoint && browse(parentEndpoint(browser.endpoint))}><Icon name="arrowUp" /></button>
      {!local && <button type="button" aria-label={t("transfer.resetDeviceRoot")} title={t("transfer.resetDeviceRoot")}
        disabled={!selectedDevice?.workspace_root.trim() || browser.loading || deviceMutating} onMouseDown={preserveContentFocus} onClick={() => void useTransferStore.getState().resetDeviceRoot(side, deviceId)}><Icon name="folder" /></button>}
      <div className="transfer-address"><DirectoryPathInput label={t("transfer.path")} placeholder={local ? t("transfer.localPath") : "/home"}
        value={path} onChange={setPath} onNavigate={(value) => { if (!deviceMutating) submit(value); }}
        endpoint={local ? { type: "local", dir: path } : selectedDevice ? { type: "device", device_id: deviceId, path } : null}
        contextKey={JSON.stringify([side, local, deviceId, sourceRevision])} directory={browser.directory} disabled={browser.loading || deviceMutating} />
        {local && <button type="button" aria-label={t("transfer.chooseFolder")} title={t("transfer.chooseFolder")} disabled={browser.loading || deviceMutating} onClick={() => void chooseFolder()}>
          <Icon name="folderOpen" />
        </button>}
        <button type="submit" aria-label={t("transfer.go")} title={t("transfer.go")} disabled={deviceMutating || browser.loading || !path.trim() || (!local && !selectedDevice)} onMouseDown={preserveContentFocus}><Icon name="arrowRight" /></button>
      </div>
      <button type="button" aria-label={t("transfer.refresh")} title={t("transfer.refresh")} disabled={!browser.endpoint || browser.loading || deviceMutating} onMouseDown={preserveContentFocus} onClick={() => browser.endpoint && browse(browser.endpoint)}><Icon name="refresh" className={browser.loading ? "icon-spinning" : ""} /></button>
    </form>
    {!local ? <div className="transfer-file-actions" role="toolbar" aria-label={t("transfer.fileManagement")} title={fileBlocker ?? undefined}>
      <button disabled={fileUnavailable} onClick={() => requestFileAction("create-file")}>{t("workspace.newFile")}</button>
      <button disabled={fileUnavailable} onClick={() => requestFileAction("create-dir")}>{t("workspace.newDir")}</button>
      <button disabled={fileUnavailable || !selectedEntry} onClick={() => selectedEntry && requestFileAction("rename", selectedEntry)}>{t("workspace.rename")}</button>
      <button disabled={fileUnavailable || !selectedEntry} onClick={() => selectedEntry && requestFileAction("delete", selectedEntry)}>{t("workspace.delete")}</button>
    </div> : <div className="transfer-file-actions transfer-file-summary"><span>{browser.directory ? t("transfer.entryCount", { count: entries.length }) : t("transfer.local")}</span></div>}
    <div className="transfer-files" aria-busy={browser.loading} onContextMenu={(event) => openFileMenu(event)}>
      {browser.loading && entries.length > 0 && <p role="status" className="transfer-hint">{t("transfer.loading")}</p>}
      {browser.error && <div role="alert" className="transfer-browser-error"><Icon name="alert" /><div><strong>{t("transfer.readFailed")}</strong><p>{browser.error}</p>
        {browser.endpoint && <button disabled={browser.loading || deviceMutating} onMouseDown={preserveContentFocus} onClick={() => browser.endpoint && browse(browser.endpoint)}><Icon name="refresh" />{t("workspaceRun.retry")}</button>}
      </div></div>}
      {browser.directory && (!browser.error || entries.length > 0) && <table><thead><tr><th className="transfer-select-column"><input type="checkbox" aria-label={t("transfer.selectAll")} disabled={!selectable.length} checked={selectable.length > 0 && selectable.every((e) => browser.selected.includes(e.name))} onChange={(event) => useTransferStore.getState().select(side, event.target.checked ? selectable.map((e) => e.name) : [])} /></th><th>{t("transfer.name")}</th><th className="transfer-size-column">{t("transfer.size")}</th><th className="transfer-action-column">{t("transfer.action")}</th></tr></thead>
        <tbody>{entries.slice(currentPage * 100, (currentPage + 1) * 100).map((entry) => <tr key={entry.name} className={browser.selected.includes(entry.name) ? "selected" : undefined} onContextMenu={(event) => openFileMenu(event, entry)}>
          <td><input type="checkbox" aria-label={t("transfer.selectEntry", { name: entry.name })} disabled={!["file", "dir"].includes(entry.kind)} checked={browser.selected.includes(entry.name)} onChange={(event) => useTransferStore.getState().select(side, event.target.checked ? [...browser.selected, entry.name] : browser.selected.filter((n) => n !== entry.name))} /></td>
          <td><button className="transfer-file-name" title={entry.name} disabled={deviceMutating || !["file", "dir"].includes(entry.kind)} onClick={() => {
            if (entry.kind === "dir" && browser.endpoint) browse(appendEndpoint(browser.endpoint, entry.name));
            else useTransferStore.getState().select(side, browser.selected.includes(entry.name) ? browser.selected.filter((n) => n !== entry.name) : [...browser.selected, entry.name]);
          }}><FileIcon name={entry.name} directory={entry.kind === "dir"} /><span>{entry.name}</span></button>
            {!["file", "dir"].includes(entry.kind) && <small>{t("transfer.unsupported")}</small>}</td>
          <td className="transfer-file-size">{entry.kind === "file" ? transferBytes(entry.size) : "—"}</td>
          <td><button className="transfer-entry-action" disabled={unavailable || !["file", "dir"].includes(entry.kind)} title={actionTitle(entry.name)} aria-label={actionTitle(entry.name)} onClick={() => void useTransferStore.getState().prepare(side, exclude, [entry.name])}>{side === "left" ? <>{t(`transfer.${action}`)} <span aria-hidden="true">→</span></> : <><span aria-hidden="true">←</span> {t(`transfer.${action}`)}</>}</button></td>
        </tr>)}</tbody></table>}
      {entries.length === 0 && !browser.error && <div role={browser.loading ? "status" : undefined}>
        <EmptyState compact icon={browser.loading ? "refresh" : "folderOpen"}
          title={t(browser.loading ? "transfer.loading" : browser.directory ? "transfer.emptyDirectory" : !local && !selectedDevice ? "transfer.selectDevice" : "transfer.chooseDirectory")}
          description={!browser.loading && !browser.directory && selectedDevice ? t("transfer.chooseDirectoryHint") : undefined}>
          {!browser.loading && !browser.directory && local && <button disabled={deviceMutating} onClick={() => void chooseFolder()}><Icon name="folderOpen" />{t("transfer.chooseFolder")}</button>}
        </EmptyState>
      </div>}
    </div>
    {entries.length > 100 && <div className="transfer-file-pages"><button aria-label={t("transfer.previousPage")} disabled={currentPage === 0} onMouseDown={preserveContentFocus} onClick={() => setPage(currentPage - 1)}>←</button> {currentPage + 1} / {Math.ceil(entries.length / 100)} <button aria-label={t("transfer.nextPage")} disabled={(currentPage + 1) * 100 >= entries.length} onMouseDown={preserveContentFocus} onClick={() => setPage(currentPage + 1)}>→</button></div>}
    {browser.selected.length > 0 && <div className="transfer-selection-actions">
      <button className="transfer-batch-action" disabled={unavailable} title={actionTitle(browser.selected.join(", "))} onClick={() => void useTransferStore.getState().prepare(side, exclude)}>{t(`transfer.${action}Selected`, { count: browser.selected.length })}</button>
    </div>}
    {!local && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    {fileRequest && <TransferFileDialog request={fileRequest.request} onClose={() => setFileRequest(null)} controller={{
      current: () => deviceFileContextCurrent(fileRequest.context),
      mutate: (action) => mutateDeviceFile(fileRequest.context, action),
      error: () => useTransferStore.getState().error,
    }} />}
  </div>;
}

export function FileTransferPanel({ visible, collapsed, onToggleCollapse }: PanelComponentProps) {
  const { t } = useTranslation();
  const planning = useTransferStore((s) => s.planning);
  const plan = useTransferStore((s) => s.plan);
  const planOwner = useTransferStore((s) => s.planOwner);
  const error = useTransferStore((s) => s.error);
  const left = useTransferStore((s) => s.left.directory?.endpoint);
  const right = useTransferStore((s) => s.right.directory?.endpoint);
  const devices = useAppStore((s) => s.devices);
  const workspace = useAppStore((s) => s.workspace);
  const selectedDeviceId = useAppStore((s) => s.selectedDeviceId);
  const environmentReady = useAppStore((s) => s.environmentReady);
  const { hidden, exclude } = useTransferStore((s) => s.options);
  const setHidden = (hidden: boolean) => useTransferStore.setState((s) => ({ options: { ...s.options, hidden } }));
  const setExclude = (exclude: boolean) => useTransferStore.setState((s) => ({ options: { ...s.options, exclude } }));
  useEffect(() => {
    if (!visible || !environmentReady) return;
    useTransferStore.getState().restore();
  }, [visible, devices, workspace, selectedDeviceId, environmentReady]);
  return <div className="file-transfer-panel">
    <PanelTitle title={t("transfer.title")} collapsed={collapsed} onToggle={onToggleCollapse} className="center-panel-header">
      <button className="transfer-hide" aria-label={t("transfer.hide")} title={t("transfer.hide")} onMouseDown={preserveContentFocus} onClick={() => preserveLayoutFocus(() => {
        const state = useAppStore.getState();
        state.setLayout({ panelVisible: { ...state.layout.panelVisible, transfer: false } });
      })}><Icon name="close" /></button>
    </PanelTitle>
    {!collapsed && <div className="transfer-content">
      <div className="transfer-toolbar">
        <label><input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> {t("transfer.showHidden")}</label>
        <label><input type="checkbox" checked={exclude} onChange={(e) => setExclude(e.target.checked)} /> {t("transfer.projectFiles")}</label>
        <details className="transfer-limits"><summary>{t("transfer.limitLabel")}</summary><p>{t("transfer.limits")}</p></details>
      </div>
      <div className="transfer-browsers"><Browser side="left" hidden={hidden} exclude={exclude} /><Browser side="right" hidden={hidden} exclude={exclude} /></div>
      {left && right && sameTransferHost(left, right) && <p role="status" className="transfer-hint">{t("transfer.distinctLocations")}</p>}
      {planning && <p role="status" className="transfer-hint">{t("transfer.scanning")}</p>}
      {error && <div role="alert" className="transfer-error">{error} <button aria-label={t("transfer.dismiss")} onMouseDown={preserveContentFocus} onClick={() => useTransferStore.setState({ error: null })}>×</button></div>}
      <TransferQueue visible={visible} />
    </div>}
    {plan && planOwner !== "workspace" && visible && !collapsed && <TransferPlanDialog key={plan.id} plan={plan} />}
  </div>;
}
