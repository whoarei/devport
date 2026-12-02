use super::RunStatus;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

type Records = VecDeque<RunStatus>;

#[derive(Clone, Serialize)]
pub struct HistoryRecoveryNotice {
    pub directory: PathBuf,
    pub session_only: bool,
}

#[derive(Clone)]
pub(super) struct HistoryFiles {
    path: PathBuf,
    pub notice: Option<HistoryRecoveryNotice>,
}

impl HistoryFiles {
    pub fn open(directory: &Path, logs: &Path) -> (Self, Records) {
        let primary = directory.join("history.json");
        let recovery = directory.join("history.recovery.json");
        let saved = read_index(&primary);
        let pending = read_index(&recovery);
        let protected = |path, session_only, error: io::Error| {
            tracing::warn!(
                "preserving history and run logs in {}: {error}",
                directory.display()
            );
            Self {
                path,
                notice: Some(HistoryRecoveryNotice {
                    directory: directory.into(),
                    session_only,
                }),
            }
        };
        let pending = match pending {
            Ok(records) => records,
            Err(error) => {
                return (
                    protected(recovery, true, error),
                    saved.ok().flatten().unwrap_or_default(),
                )
            }
        };
        let saved = match saved {
            Ok(Some(records)) => records,
            Ok(None) if pending.is_none() && !has_logs(logs) => Records::new(),
            result => {
                let error = result.err().unwrap_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "history.json is missing while run data exists",
                    )
                });
                return (
                    protected(recovery, false, error),
                    pending.unwrap_or_default(),
                );
            }
        };
        if let Some(mut merged) = pending {
            // Recovery records are newer. A crash between publishing and removing
            // the recovery index may leave the same records in both files.
            let ids: HashSet<_> = merged.iter().map(|run| run.run_id.clone()).collect();
            merged.extend(saved.into_iter().filter(|run| !ids.contains(&run.run_id)));
            if let Err(error) =
                write_index(&primary, &merged).and_then(|_| fs::remove_file(&recovery))
            {
                return (protected(primary, true, error), merged);
            }
            return (
                Self {
                    path: primary,
                    notice: None,
                },
                merged,
            );
        }
        (
            Self {
                path: primary,
                notice: None,
            },
            saved,
        )
    }

    pub fn write(&self, records: &Records) -> io::Result<()> {
        if self
            .notice
            .as_ref()
            .is_some_and(|notice| notice.session_only)
        {
            return Err(io::Error::other(
                "history indexes need recovery before changes can be saved",
            ));
        }
        write_index(&self.path, records)
    }
}

fn read_index(path: &Path) -> io::Result<Option<Records>> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map(Some).map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: {error}", path.display()),
            )
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn has_logs(logs: &Path) -> bool {
    fs::read_dir(logs).map_or(true, |mut entries| {
        entries.any(|entry| {
            entry.map_or(true, |entry| {
                entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "log")
            })
        })
    })
}

fn write_index(path: &Path, history: &Records) -> io::Result<()> {
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".history-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = (|| {
        let data = serde_json::to_vec_pretty(history)?;
        file.write_all(&data)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
