import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { errorMessage, type HostKeyChange } from "../api";
import { forwardApi, parseForwardPort, readForwardRules, saveForwardRules, type ForwardProblem, type ForwardRule, type ForwardSummary } from "../portForwarding";
import { useAppStore } from "../store";
import { Icon } from "./Icon";
import "./PortForwardingPage.css";

interface StartRequest { rule: ForwardRule; fromForm: boolean }
const address = (port: number) => `127.0.0.1:${port}`;

function isInactive(session: ForwardSummary | null) {
  return !session || session.phase === "disconnected";
}

function isProblem(error: unknown): error is ForwardProblem {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string";
}

export function PortForwardingPage({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const devices = useAppStore((state) => state.devices);
  const selectedDeviceId = useAppStore((state) => state.selectedDeviceId);
  const updating = useAppStore((state) => state.updating);
  const sshDevices = devices.filter((device) => device.transport === "ssh");
  const [pickedDeviceId, setPickedDeviceId] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const pickedDevice = sshDevices.find((item) => item.id === pickedDeviceId);
  const device = pickedDevice ?? (editing ? undefined : sshDevices.find((item) => item.id === selectedDeviceId) ?? sshDevices[0]);
  const [remote, setRemote] = useState("");
  const [local, setLocal] = useState("");
  const [saved, setSaved] = useState(readForwardRules);
  const [snapshot, setSnapshot] = useState<ForwardSummary[] | null>(null);
  const [submitting, setSubmitting] = useState<StartRequest>();
  const [pendingKey, setPendingKey] = useState<{ request: StartRequest; key: HostKeyChange }>();
  const [issue, setIssue] = useState<unknown>(null);
  const [syncError, setSyncError] = useState<unknown>(null);
  const [storageError, setStorageError] = useState(false);
  const [copiedId, setCopiedId] = useState<string>();
  const [operationId, setOperationId] = useState<string>();
  const [cleanupIds, setCleanupIds] = useState<string[]>([]);
  const cleanupDialog = useRef<HTMLDialogElement>(null);
  const skipButton = useRef<HTMLButtonElement>(null);
  const [invalidField, setInvalidField] = useState<"remote" | "local">();
  const remoteField = useRef<HTMLInputElement>(null);
  const localField = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const native = isTauri();

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const rows = await forwardApi.list();
      if (request === revision.current) {
        setSnapshot(rows);
        setSyncError(null);
      }
    } catch (error) {
      if (request === revision.current) setSyncError(error);
    }
  }, []);

  useEffect(() => {
    if (!visible || !native) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(poll, 600);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [native, refresh, visible]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = setTimeout(() => setCopiedId(undefined), 1500);
    return () => clearTimeout(timer);
  }, [copiedId]);

  function message(error: unknown): string {
    if (!isProblem(error)) return errorMessage(error);
    const detail = typeof error.detail === "string" ? error.detail : "";
    return t(`portForwarding.errors.${error.code}`, { detail, defaultValue: detail || error.code });
  }

  function clearIssue() {
    setIssue(null);
    setInvalidField(undefined);
    setPendingKey(undefined);
  }

  function resetForm() {
    setRemote("");
    setLocal("");
    setEditing(undefined);
    clearIssue();
  }

  function keepRules(next: ForwardRule[]) {
    setSaved(next);
    try { saveForwardRules(next); setStorageError(false); }
    catch { setStorageError(true); }
  }

  async function start(request: StartRequest, key?: HostKeyChange) {
    clearIssue();
    setSubmitting(request);
    try {
      const summary = await forwardApi.start(request.rule, key);
      if (!saved.some((rule) => rule.id === request.rule.id)) keepRules([request.rule, ...saved]);
      if (request.fromForm) resetForm();
      ++revision.current;
      setSnapshot((rows) => [summary, ...(rows ?? []).filter((row) => row.rule.id !== summary.rule.id)]);
    } catch (error) {
      if (isProblem(error) && error.code === "host_key_changed" && typeof error.detail === "object") {
        setPendingKey({ request, key: error.detail });
      } else if (!isProblem(error) || error.code !== "canceled") {
        setIssue(error);
        if (request.fromForm && isProblem(error) && error.code === "port_in_use") {
          setInvalidField("local");
          requestAnimationFrame(() => localField.current?.focus());
        }
      }
    } finally { setSubmitting(undefined); void refresh(); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!device || submitting || operationId || updating || pendingKey) return;
    const remotePort = parseForwardPort(remote);
    const localPort = parseForwardPort(local);
    if (!remotePort || (local.trim() && !localPort)) {
      const field = !remotePort ? "remote" : "local";
      setInvalidField(field);
      setIssue({ code: field === "local" ? "invalid_local_port" : "invalid_remote_port" });
      (field === "local" ? localField : remoteField).current?.focus();
      return;
    }
    const rule = { id: editing ?? crypto.randomUUID(), device_id: device.id, remote_port: remotePort, local_port: localPort };
    if (editing) {
      keepRules(saved.map((item) => item.id === editing ? rule : item));
      resetForm();
      return;
    }
    void start({ rule, fromForm: true });
  }

  async function stop(id: string) {
    setOperationId(id);
    try { await forwardApi.stop(id); await refresh(); }
    catch (error) { setIssue(error); }
    finally { setOperationId(undefined); }
  }

  async function removeRule(id: string) {
    setOperationId(id);
    try {
      if (native) await forwardApi.removeInactive(id);
      ++revision.current;
      setSnapshot((rows) => rows?.filter((row) => row.rule.id !== id) ?? null);
      keepRules(saved.filter((rule) => rule.id !== id));
    } catch (error) {
      setIssue(error);
      setCleanupIds([]);
      if (native) void refresh();
    } finally { setOperationId(undefined); }
  }

  function editRule(rule: ForwardRule) {
    clearIssue();
    setEditing(rule.id);
    setPickedDeviceId(rule.device_id);
    setRemote(String(rule.remote_port));
    setLocal(rule.local_port?.toString() ?? "");
    remoteField.current?.scrollIntoView({ block: "nearest" });
    remoteField.current?.focus();
  }

  async function copy(id: string, port: number) {
    try { await navigator.clipboard.writeText(address(port)); setCopiedId(id); }
    catch (error) { setIssue(error); }
  }

  const rows = [
    ...(snapshot ?? []).map((session) => ({ rule: session.rule, session })),
    ...saved.filter((rule) => !snapshot?.some((session) => session.rule.id === rule.id)).map((rule) => ({ rule, session: null })),
  ];
  const activeCount = snapshot?.filter((session) => session.phase === "listening").length ?? 0;
  const inactiveRows = rows.filter(({ session }) => isInactive(session));
  const cleanupId = cleanupIds[0];
  const candidate = inactiveRows.find(({ rule }) => rule.id === cleanupId);
  const candidateId = candidate?.rule.id;
  useEffect(() => {
    const dialog = cleanupDialog.current;
    if (!dialog) return;
    if (!visible || !cleanupId) {
      if (dialog.open) dialog.close();
      if (cleanupId) setCleanupIds([]);
    } else if (!candidateId) {
      setCleanupIds((ids) => ids.filter((id) => id !== cleanupId));
    } else {
      if (!dialog.open) dialog.showModal();
      skipButton.current?.focus();
    }
  }, [visible, cleanupId, candidateId]);

  const blockForm = !native || !device || !!submitting || !!operationId || updating;
  const blockRemoval = !!submitting || !!operationId || !!editing || !!pendingKey || updating || (native && (!snapshot || syncError != null));

  return <section className="port-forwarding-page" id="port-forwarding-page" hidden={!visible} aria-labelledby="port-forwarding-title">
    <div className="port-forwarding-content">
      <header className="port-forwarding-heading">
        <h1 id="port-forwarding-title">{t("portForwarding.title")}</h1>
        <p>{t("portForwarding.description")}</p>
      </header>

      <form className="port-forwarding-form" onSubmit={submit} aria-label={t("portForwarding.formLabel")} noValidate>
        <label>{t("portForwarding.device")}
          <select value={device?.id ?? ""} onChange={(event) => { setPickedDeviceId(event.target.value); clearIssue(); }} disabled={blockForm || !!editing}>
            {!device && <option value="">{t("portForwarding.noDevice")}</option>}
            {sshDevices.map((item) => <option key={item.id} value={item.id}>{item.temporary ? `${item.name} · ${t("quickSsh.temporary")}` : item.name}</option>)}
          </select>
        </label>
        <label>{t("portForwarding.remotePort")}
          <input ref={remoteField} value={remote} onChange={(event) => { setRemote(event.target.value); clearIssue(); }} inputMode="numeric" maxLength={5} placeholder="8000" disabled={blockForm}
            aria-invalid={invalidField === "remote" || undefined} aria-describedby={invalidField === "remote" ? "port-forwarding-issue" : undefined} />
        </label>
        <label>{t("portForwarding.localPort")}
          <input ref={localField} value={local} onChange={(event) => { setLocal(event.target.value); clearIssue(); }} inputMode="numeric" maxLength={5} placeholder={t("portForwarding.automatic")} disabled={blockForm}
            aria-invalid={invalidField === "local" || undefined} aria-describedby={invalidField === "local" ? "port-forwarding-issue" : undefined} />
        </label>
        <div className="port-forwarding-actions">
          {editing && <button type="button" onClick={resetForm}>{t("portForwarding.cancel")}</button>}
          <button className="primary" type="submit" disabled={blockForm || !!pendingKey}>
            {editing ? t("portForwarding.save") : submitting?.fromForm ? t("portForwarding.phase.connecting") : t("portForwarding.start")}
          </button>
        </div>
      </form>

      {!native && <p className="port-forwarding-note">{t("portForwarding.desktopOnly")}</p>}
      {native && !device && <p className="port-forwarding-note">{t("portForwarding.noDeviceHint")} <button type="button" onClick={() => useAppStore.getState().openDeviceManager()}>{t("menu.manageDevices")}</button></p>}
      {issue != null && <p className="port-forwarding-error" role="alert" id="port-forwarding-issue">{message(issue)}</p>}
      {syncError != null && <p className="port-forwarding-error" role="alert">{message(syncError)}</p>}
      {storageError && <p className="port-forwarding-error" role="alert">{t("portForwarding.storageError")}</p>}
      {pendingKey && <section className="port-forwarding-key" aria-labelledby="port-forwarding-key-title">
        <h2 id="port-forwarding-key-title">{t("portForwarding.hostKeyTitle", { address: pendingKey.key.addr })}</h2>
        <p>{t("portForwarding.hostKeyHint")}</p>
        <dl>
          <div><dt>{t("portForwarding.savedKey")}</dt><dd><code>{pendingKey.key.saved_fingerprint}</code></dd></div>
          <div><dt>{t("portForwarding.receivedKey")}</dt><dd><code>{pendingKey.key.received_fingerprint}</code></dd></div>
        </dl>
        <div className="port-forwarding-actions">
          <button type="button" onClick={clearIssue}>{t("portForwarding.cancel")}</button>
          <button type="button" className="primary" onClick={() => void start(pendingKey.request, pendingKey.key)} disabled={updating}>{t("portForwarding.confirmKey")}</button>
        </div>
      </section>}

      <section className="port-forwarding-list" aria-labelledby="port-forwarding-list-heading">
        <header><h2 id="port-forwarding-list-heading">{t("portForwarding.rules")}</h2>
          <div className="port-forwarding-actions">
            <span className={activeCount ? "has-listeners" : undefined} role="status">{t("portForwarding.listeningCount", { count: activeCount })}</span>
            <button type="button" disabled={blockRemoval || !inactiveRows.length}
              onClick={() => setCleanupIds(inactiveRows.map(({ rule }) => rule.id))}>{t("portForwarding.clearInactive")}</button>
          </div>
        </header>
        {rows.length === 0 ? <p className="port-forwarding-empty">{t("portForwarding.empty")}</p> : <>
          <div className="port-forwarding-columns" aria-hidden="true"><span>{t("portForwarding.localAddress")}</span><span>{t("portForwarding.destination")}</span><span>{t("portForwarding.status")}</span><span>{t("portForwarding.actions")}</span></div>
          <ul>
            {rows.map(({ rule, session }) => {
              const target = sshDevices.find((item) => item.id === rule.device_id);
              const phase = session?.phase ?? "stopped";
              const running = !isInactive(session);
              const canStart = !!target && !submitting && !operationId && !updating && !editing && !pendingKey;
              const port = phase === "listening" ? session?.bound_port : null;
              return <li key={rule.id}>
                <div className="port-forwarding-row">
                  <div className="port-forwarding-address">
                    <span className="port-forwarding-mobile-label">{t("portForwarding.localAddress")}</span>
                    <code>{port ? address(port) : rule.local_port ? t("portForwarding.configuredPort", { port: rule.local_port }) : "—"}</code>
                    {port != null && <button type="button" className="port-forwarding-quiet" onClick={() => void copy(rule.id, port)}>{copiedId === rule.id ? t("portForwarding.copied") : t("portForwarding.copy")}</button>}
                  </div>
                  <div className="port-forwarding-target">
                    <span className="port-forwarding-mobile-label">{t("portForwarding.destination")}</span>
                    <strong>{target?.name ?? session?.device_name ?? t("portForwarding.unknownDevice")}</strong><code>{address(rule.remote_port)}</code>
                  </div>
                  <span className="port-forwarding-phase" data-phase={phase}>{t(`portForwarding.phase.${phase}`)}</span>
                  <div className="port-forwarding-actions">
                    {running ? <button type="button" onClick={() => void stop(rule.id)} disabled={phase === "stopping" || !!operationId || updating}>
                      {phase === "connecting" ? t("portForwarding.cancel") : t("portForwarding.stop")}
                    </button> : <>
                      {!session && target && <button type="button" className="port-forwarding-quiet" onClick={() => editRule(rule)} disabled={!canStart}>{t("portForwarding.edit")}</button>}
                      <button type="button" className="port-forwarding-quiet" disabled={blockRemoval} onClick={() => void removeRule(rule.id)}>{t("portForwarding.remove")}</button>
                      {target && <button type="button" disabled={!canStart} onClick={() => void start({ rule, fromForm: false })}>
                        {phase === "disconnected" ? t("portForwarding.retry") : t("portForwarding.startSaved")}
                      </button>}
                    </>}
                  </div>
                </div>
                {session?.problem && <p className="port-forwarding-row-note"><Icon name="alert" />{message(session.problem)}</p>}
              </li>;
            })}
          </ul>
        </>}
      </section>
      <dialog ref={cleanupDialog} className="confirm-dialog" aria-labelledby="forward-cleanup-title" aria-describedby="forward-cleanup-rule"
        onCancel={(event) => { event.preventDefault(); if (!operationId) setCleanupIds([]); }}>
        <h3 id="forward-cleanup-title">{t("portForwarding.removeRuleTitle")}</h3>
        {candidate && <p id="forward-cleanup-rule">{t("portForwarding.removeRuleDetails", {
          local: candidate.rule.local_port ?? t("portForwarding.autoPort"),
          device: sshDevices.find((item) => item.id === candidate.rule.device_id)?.name ?? candidate.session?.device_name ?? candidate.rule.device_id,
          remote: candidate.rule.remote_port,
        })}</p>}
        <div className="dialog-actions">
          <button type="button" disabled={!!operationId} onClick={() => setCleanupIds([])}>{t("portForwarding.endCleanup")}</button>
          <button type="button" ref={skipButton} disabled={!!operationId} onClick={() => setCleanupIds((ids) => ids.slice(1))}>{t("portForwarding.skip")}</button>
          <button type="button" className="danger" disabled={blockRemoval || !candidateId} onClick={() => candidateId && void removeRule(candidateId)}>{t("portForwarding.remove")}</button>
        </div>
      </dialog>
    </div>
  </section>;
}
