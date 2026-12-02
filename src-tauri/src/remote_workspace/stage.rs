//! 跨设备运行的暂存下载：把远端工作区复制到本机临时目录，
//! 之后完全复用既有的本机工作区上传管线（00004-workspace-and-sync.md）。
//!
//! 限额与过滤对齐 SSH 上传策略（workspace_upload::SSH）：64 MiB/文件、
//! 256 MiB/总量、4096 条目、1024 路径长度，跳过 .git/.hg/.svn；
//! 符号链接在 list_dir 层已被过滤。运行结束后由 Drop 清理临时目录。
use super::RemoteWorkspace;
use crate::device::DeviceProfile;
use crate::error::{Result, RunnerError};
use crate::workspace_upload;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// 远端返回的条目名必须是可安全落到本机的单一路径组件。
/// `components` 面向相对路径（按 `/` 分段逐段校验），所以还要额外要求
/// 恰好一段：否则 "a/b" 会被拼成本地子目录而不是一个文件名。
fn safe_name(name: &str) -> Result<()> {
    let parts = crate::workspace::components(name)
        .map_err(|_| failed(format!("远端工作区返回了非法条目名：{name:?}")))?;
    if parts.len() != 1 {
        return Err(failed(format!("远端工作区返回了非法条目名：{name:?}")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{create_staged_entry, safe_name, Staging};
    use tokio::io::AsyncWriteExt;

    #[test]
    fn only_plain_component_names_reach_the_local_staging_directory() {
        for good in [
            "main.py",
            ".python-version",
            ".env",
            ".config",
            "sub dir",
            "a-b_c.txt",
        ] {
            assert!(safe_name(good).is_ok(), "should accept {good:?}");
        }
        // 远端响应是半可信输入：路径穿越、分隔符、Windows 保留名与控制字符
        // 都不能变成暂存目录里的本地路径
        for bad in [
            "..",
            ".",
            "",
            "a/b",
            "..\\x",
            "C:evil",
            "aux",
            "nul.txt",
            "trailing.",
            "trail ",
            "a\0b",
            "a\nb",
        ] {
            assert!(safe_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[tokio::test]
    async fn staging_never_truncates_files_and_reports_both_source_paths_on_collisions() {
        let dir = std::env::temp_dir().join(format!("rr-stage-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let staging = Staging { dir };
        let root = staging.path();
        create_staged_entry(root, "src", true).await.unwrap();
        let mut file = create_staged_entry(root, "src/Config.py", false)
            .await
            .unwrap()
            .unwrap();
        file.write_all(b"first source").await.unwrap();
        file.flush().await.unwrap();
        drop(file);
        assert!(create_staged_entry(root, "src/Config.py", false)
            .await
            .is_err());
        assert!(create_staged_entry(root, "src/Config.py", true)
            .await
            .is_err());
        let alias = "src/config.py";
        if root.join(alias).exists() {
            for is_dir in [true, false] {
                let error = create_staged_entry(root, alias, is_dir)
                    .await
                    .unwrap_err()
                    .to_string();
                assert!(
                    error.contains("src/Config.py") && error.contains(alias),
                    "{error}"
                );
            }
        } else {
            assert!(create_staged_entry(root, alias, false)
                .await
                .unwrap()
                .is_some());
        }
        assert_eq!(
            std::fs::read(root.join("src/Config.py")).unwrap(),
            b"first source"
        );
    }
}

pub struct Staging {
    dir: PathBuf,
}

impl Staging {
    pub fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.dir) {
            tracing::warn!("cleanup staging {} failed: {error}", self.dir.display());
        }
    }
}

fn failed(message: impl Into<String>) -> RunnerError {
    RunnerError::TaskFailed(message.into())
}

/// The local filesystem decides whether two remote names alias. Look up its
/// preserved spelling only on a failed exclusive create, including file/dir collisions.
async fn create_staged_entry(
    root: &Path,
    relative: &str,
    is_dir: bool,
) -> Result<Option<tokio::fs::File>> {
    let target = root.join(relative);
    let created = if is_dir {
        tokio::fs::create_dir(&target).await.map(|()| None)
    } else {
        tokio::fs::File::create_new(&target).await.map(Some)
    };
    let error = match created {
        Ok(entry) => return Ok(entry),
        Err(error) => error,
    };
    let root = root.to_owned();
    let existing = tokio::task::spawn_blocking(move || {
        let wanted = same_file::Handle::from_path(&target).ok()?;
        std::fs::read_dir(target.parent()?)
            .ok()?
            .flatten()
            .find_map(|entry| {
                let path = entry.path();
                let actual = same_file::Handle::from_path(&path).ok()?;
                if wanted == actual {
                    Some(path.strip_prefix(&root).ok()?.to_str()?.replace('\\', "/"))
                } else {
                    None
                }
            })
    })
    .await
    .map_err(|e| failed(e.to_string()))?;
    if let Some(existing) = existing {
        return Err(failed(format!(
            "本机暂存目录中的名称冲突：{existing:?} 与 {relative:?}。请在源工作区重命名后重新同步"
        )));
    }
    Err(error.into())
}

/// 下载 source 设备上的 workspace 到本机临时目录
pub async fn download(
    source: &DeviceProfile,
    config_dir: &Path,
    path: &str,
    run_id: &str,
) -> Result<Staging> {
    let mut remote = RemoteWorkspace::open(source, config_dir, path)
        .await
        .map_err(|e| failed(format!("打开远端工作区失败：{}", e.message)))?;
    let dir = std::env::temp_dir().join(format!("remote-runner-stage-{run_id}"));
    tokio::fs::create_dir(&dir).await?;
    let staging = Staging { dir };
    // 失败路径由 staging 的 Drop 负责清理半成品目录
    download_tree(&mut remote, &staging.dir).await?;
    tracing::info!(
        "staged remote workspace {}:{} for run {run_id} at {}",
        source.name,
        path,
        staging.dir.display()
    );
    Ok(staging)
}

async fn download_tree(remote: &mut RemoteWorkspace, local: &Path) -> Result<()> {
    let policy = workspace_upload::SSH;
    let mut entries = 0usize;
    let mut total = 0u64;
    let mut stack = vec![String::new()];
    while let Some(rel) = stack.pop() {
        let list = remote
            .list_dir(&rel)
            .await
            .map_err(|e| failed(format!("列举远端目录失败：{}", e.message)))?;
        for entry in list {
            if matches!(entry.name.as_str(), ".git" | ".hg" | ".svn")
                || (rel.is_empty() && entry.name == ".runner")
            {
                continue;
            }
            // 文件名来自远端：落到本机前逐条校验，拒绝 . / ..、分隔符与保留名
            safe_name(&entry.name)?;
            entries += 1;
            if entries > policy.entry_limit {
                return Err(failed(format!(
                    "远端工作区条目超过 {} 上限",
                    policy.entry_limit
                )));
            }
            let child_rel = if rel.is_empty() {
                entry.name.clone()
            } else {
                format!("{rel}/{}", entry.name)
            };
            if child_rel.len() > policy.path_limit {
                return Err(failed(format!(
                    "远端工作区路径超过 {} 上限",
                    policy.path_limit
                )));
            }
            if let Some(mut file) = create_staged_entry(local, &child_rel, entry.is_dir).await? {
                let data = remote
                    .read_raw(&child_rel, policy.file_limit)
                    .await
                    .map_err(|e| failed(format!("下载 {child_rel} 失败：{}", e.message)))?;
                total += data.len() as u64;
                if total > policy.total_limit as u64 {
                    return Err(failed(format!(
                        "远端工作区总大小超过 {} 上限",
                        policy.total_limit
                    )));
                }
                file.write_all(&data).await?;
                file.flush().await?;
            } else {
                stack.push(child_rel);
            }
        }
    }
    Ok(())
}
