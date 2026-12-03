//! Local, loopback-only TCP listeners carried over independent SSH connections.
use crate::commands::AppState;
use crate::device::{DeviceProfile, TransportKind};
use crate::error::{HostKeyChange, RunnerError};
use crate::ssh::client::SshConnection;
use crate::update::UpdateState;
use parking_lot::Mutex;
use russh::ChannelOpenFailure;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch, RwLock};
use tokio::task::JoinSet;

const MAX_RULES: usize = 32;
const MAX_CLIENTS: usize = 32;
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(15);
const LOOPBACK: &str = "127.0.0.1";

type Result<T> = std::result::Result<T, Fault>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "code", content = "detail")]
pub enum Fault {
    InvalidRule,
    UnavailableDevice,
    PortInUse,
    Limit,
    Busy,
    Canceled,
    HostKeyChanged(HostKeyChange),
    Connection(String),
    Disconnected,
    ForwardingDenied,
    RemoteUnavailable,
    ChannelTimeout,
    Relay(String),
}

impl From<RunnerError> for Fault {
    fn from(error: RunnerError) -> Self {
        match error {
            RunnerError::HostKeyMismatch(change) => Self::HostKeyChanged(change),
            RunnerError::DeviceNotFound(_) => Self::UnavailableDevice,
            other => Self::Connection(other.to_string()),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rule {
    pub id: String,
    pub device_id: String,
    pub remote_port: u16,
    pub local_port: Option<u16>,
}

impl Rule {
    fn validate(&self) -> Result<()> {
        if uuid::Uuid::parse_str(&self.id).is_err()
            || self.device_id.is_empty()
            || self.device_id.len() > 256
            || self.remote_port == 0
            || self.local_port == Some(0)
        {
            return Err(Fault::InvalidRule);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Connecting,
    Listening,
    Stopping,
    Disconnected,
}

#[derive(Clone, Debug, Serialize)]
pub struct Summary {
    pub rule: Rule,
    pub device_name: String,
    pub phase: Phase,
    pub bound_port: Option<u16>,
    pub problem: Option<Fault>,
    #[serde(skip)]
    order: u64,
}

struct Entry {
    summary: Summary,
    cancel: Option<oneshot::Sender<()>>,
    done: watch::Receiver<bool>,
}

impl Entry {
    fn stop(&mut self) -> watch::Receiver<bool> {
        if let Some(cancel) = self.cancel.take() {
            self.summary.phase = Phase::Stopping;
            let _ = cancel.send(());
        }
        self.done.clone()
    }
}

#[derive(Default)]
struct StateData {
    entries: HashMap<String, Entry>,
    next_order: u64,
}

#[derive(Clone, Default)]
pub struct Manager {
    state: Arc<Mutex<StateData>>,
    close_gate: Arc<RwLock<()>>,
}

impl Manager {
    fn start(
        &self,
        rule: Rule,
        device: DeviceProfile,
        config_dir: PathBuf,
        confirmation: Option<HostKeyChange>,
    ) -> Result<oneshot::Receiver<Result<Summary>>> {
        rule.validate()?;
        if device.transport != TransportKind::Ssh {
            return Err(Fault::UnavailableDevice);
        }
        device.validate()?;
        let _gate = self.close_gate.try_read().map_err(|_| Fault::Busy)?;
        let mut state = self.state.lock();
        let previous = state.entries.get(&rule.id);
        if previous.is_some_and(|entry| entry.summary.phase != Phase::Disconnected) {
            return Err(Fault::Busy);
        }
        if previous.is_none() && state.entries.len() >= MAX_RULES {
            return Err(Fault::Limit);
        }
        let previous = previous.map(|entry| entry.summary.clone());
        state.next_order += 1;
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (done_tx, done_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel();
        let summary = Summary {
            rule: rule.clone(),
            device_name: device.name.clone(),
            phase: Phase::Connecting,
            bound_port: None,
            problem: None,
            order: state.next_order,
        };
        state.entries.insert(
            rule.id.clone(),
            Entry {
                summary,
                cancel: Some(cancel_tx),
                done: done_rx,
            },
        );
        let manager = self.clone();
        tokio::spawn(async move {
            manager
                .run(
                    rule,
                    device,
                    &config_dir,
                    confirmation,
                    cancel_rx,
                    ready_tx,
                    previous,
                )
                .await;
            let _ = done_tx.send(true);
        });
        Ok(ready_rx)
    }

    async fn run(
        &self,
        rule: Rule,
        device: DeviceProfile,
        config_dir: &Path,
        confirmation: Option<HostKeyChange>,
        mut cancel: oneshot::Receiver<()>,
        ready: oneshot::Sender<Result<Summary>>,
        previous: Option<Summary>,
    ) {
        let setup = async {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, rule.local_port.unwrap_or(0)))
                .await
                .map_err(|error| {
                    if error.kind() == std::io::ErrorKind::AddrInUse {
                        Fault::PortInUse
                    } else {
                        Fault::Connection(error.to_string())
                    }
                })?;
            let port = listener
                .local_addr()
                .map_err(|error| Fault::Connection(error.to_string()))?
                .port();
            let (connection, socket) =
                SshConnection::connect_managed(&device, config_dir, confirmation).await?;
            Ok((listener, port, connection, socket))
        };
        let established = tokio::select! {
            biased;
            _ = &mut cancel => Err(Fault::Canceled),
            result = setup => result,
        };
        let (listener, port, connection, socket) = match established {
            Ok(established) => established,
            Err(error) => {
                let mut state = self.state.lock();
                let error = if state.entries[&rule.id].summary.phase == Phase::Stopping {
                    Fault::Canceled
                } else {
                    error
                };
                if let Some(summary) = previous.filter(|_| error != Fault::Canceled) {
                    let entry = state.entries.get_mut(&rule.id).expect("registered tunnel");
                    entry.summary = summary;
                    entry.cancel = None;
                } else {
                    state.entries.remove(&rule.id);
                }
                let _ = ready.send(Err(error));
                return;
            }
        };
        let listening = {
            let mut state = self.state.lock();
            let entry = state.entries.get_mut(&rule.id).expect("registered tunnel");
            (entry.summary.phase == Phase::Connecting).then(|| {
                entry.summary.phase = Phase::Listening;
                entry.summary.bound_port = Some(port);
                entry.summary.clone()
            })
        };
        let outcome = if let Some(summary) = listening {
            let _ = ready.send(Ok(summary));
            self.relay(&rule, listener, connection, &mut cancel).await
        } else {
            drop(listener);
            let _ = ready.send(Err(Fault::Canceled));
            None
        };
        drop(socket);
        let mut state = self.state.lock();
        let entry = state.entries.get_mut(&rule.id).expect("registered tunnel");
        if let Some(problem) = outcome.filter(|_| entry.summary.phase != Phase::Stopping) {
            entry.summary.phase = Phase::Disconnected;
            entry.summary.bound_port = None;
            entry.summary.problem = Some(problem);
            entry.cancel = None;
        } else {
            state.entries.remove(&rule.id);
        }
    }

    async fn relay(
        &self,
        rule: &Rule,
        listener: TcpListener,
        connection: SshConnection,
        cancel: &mut oneshot::Receiver<()>,
    ) -> Option<Fault> {
        let mut clients = JoinSet::new();
        let mut check = tokio::time::interval(Duration::from_secs(1));
        let outcome = loop {
            tokio::select! {
                biased;
                _ = &mut *cancel => break None,
                _ = check.tick() => {
                    if connection.handle.is_closed() { break Some(Fault::Disconnected); }
                }
                Some(result) = clients.join_next(), if !clients.is_empty() => {
                    // An unanswered open may still be pending inside russh. Release the
                    // connection so a stuck server cannot accumulate abandoned channels.
                    match result {
                        Ok(Some(problem)) => break Some(problem),
                        Err(error) => self.record_problem(&rule.id, Some(Fault::Relay(error.to_string()))),
                        Ok(None) => {}
                    }
                }
                incoming = listener.accept(), if clients.len() < MAX_CLIENTS => {
                    let (client, peer) = match incoming {
                        Ok(incoming) => incoming,
                        Err(error) => break Some(Fault::Connection(error.to_string())),
                    };
                    let connection = connection.clone();
                    let manager = self.clone();
                    let id = rule.id.clone();
                    let remote_port = rule.remote_port;
                    clients.spawn(async move {
                        match open_channel(&connection, peer, remote_port).await {
                            Ok(channel) => {
                                manager.record_problem(&id, None);
                                let mut client = client;
                                let mut channel = channel.into_stream();
                                if let Err(error) = tokio::io::copy_bidirectional(&mut client, &mut channel).await {
                                    manager.record_problem(&id, Some(Fault::Relay(error.to_string())));
                                }
                            }
                            Err(Fault::ChannelTimeout) => return Some(Fault::ChannelTimeout),
                            Err(error) => manager.record_problem(&id, Some(error)),
                        }
                        None
                    });
                }
            }
        };
        drop(listener);
        clients.shutdown().await;
        outcome
    }

    fn record_problem(&self, id: &str, problem: Option<Fault>) {
        if let Some(entry) = self.state.lock().entries.get_mut(id) {
            if entry.summary.phase == Phase::Listening {
                entry.summary.problem = problem;
            }
        }
    }

    fn snapshot(&self) -> Vec<Summary> {
        let mut summaries: Vec<_> = self
            .state
            .lock()
            .entries
            .values()
            .map(|entry| entry.summary.clone())
            .collect();
        summaries.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.order));
        summaries
    }

    fn remove_inactive(&self, id: &str) -> Result<()> {
        let mut state = self.state.lock();
        if let Some(entry) = state.entries.get(id) {
            if entry.summary.phase != Phase::Disconnected {
                return Err(Fault::Busy);
            }
            state.entries.remove(id);
        }
        Ok(())
    }

    async fn stop(&self, id: &str) {
        let result = {
            let mut state = self.state.lock();
            match state.entries.get_mut(id) {
                Some(entry) if entry.summary.phase == Phase::Disconnected => {
                    state.entries.remove(id);
                    None
                }
                Some(entry) => Some(entry.stop()),
                None => None,
            }
        };
        if let Some(mut done) = result {
            let _ = done.wait_for(|done| *done).await;
        }
    }

    pub async fn stop_all(&self) {
        let _gate = self.close_gate.write().await;
        let waits = {
            let mut state = self.state.lock();
            state
                .entries
                .retain(|_, entry| entry.summary.phase != Phase::Disconnected);
            state
                .entries
                .values_mut()
                .map(Entry::stop)
                .collect::<Vec<_>>()
        };
        for mut done in waits {
            let _ = done.wait_for(|done| *done).await;
        }
    }
}

async fn open_channel(
    connection: &SshConnection,
    peer: SocketAddr,
    remote_port: u16,
) -> Result<russh::Channel<russh::client::Msg>> {
    tokio::time::timeout(
        CHANNEL_TIMEOUT,
        connection.handle.channel_open_direct_tcpip(
            LOOPBACK,
            u32::from(remote_port),
            peer.ip().to_string(),
            u32::from(peer.port()),
        ),
    )
    .await
    .map_err(|_| Fault::ChannelTimeout)?
    .map_err(|error| match error {
        russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::AdministrativelyProhibited | ChannelOpenFailure::UnknownChannelType,
        ) => Fault::ForwardingDenied,
        russh::Error::ChannelOpenFailure(ChannelOpenFailure::ConnectFailed) => {
            Fault::RemoteUnavailable
        }
        other => Fault::Relay(other.to_string()),
    })
}

#[tauri::command]
pub async fn start_port_forward(
    state: State<'_, AppState>,
    updates: State<'_, UpdateState>,
    rule: Rule,
    host_key_confirmation: Option<HostKeyChange>,
) -> Result<Summary> {
    let ready = {
        let _gate = updates.allow_run()?;
        rule.validate()?;
        let device = state.device_store.get(&rule.device_id)?;
        state.port_forwards.start(
            rule,
            device,
            state.config_dir.clone(),
            host_key_confirmation,
        )?
    };
    ready.await.unwrap_or(Err(Fault::Canceled))
}

#[tauri::command]
pub fn list_port_forwards(state: State<'_, AppState>) -> Vec<Summary> {
    state.port_forwards.snapshot()
}

#[tauri::command]
pub fn remove_inactive_port_forward(state: State<'_, AppState>, id: String) -> Result<()> {
    state.port_forwards.remove_inactive(&id)
}

#[tauri::command]
pub async fn stop_port_forward(state: State<'_, AppState>, id: String) -> Result<()> {
    state.port_forwards.stop(&id).await;
    Ok(())
}

#[tauri::command]
pub async fn stop_all_port_forwards(state: State<'_, AppState>) -> Result<()> {
    state.port_forwards.stop_all().await;
    Ok(())
}

#[cfg(test)]
mod tests;
