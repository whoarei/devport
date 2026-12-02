//! SSH 设备工作区：经标准 SFTP 子系统浏览 / 编辑设备上的目录（00004-workspace-and-sync.md）。
//!
//! 安全模型与本机工作区对齐：工作区根 canonicalize 一次（允许配置路径
//! 经过链接，操作落在真实目录上），根以下每一级组件都以 LSTAT 拒绝符号
//! 链接；相对路径组件复用 workspace::components 校验。
use crate::device::DeviceProfile;
use crate::ssh::client::SshConnection;
use crate::ssh::filesync::{atomic_replace, open_sftp_stream, POSIX_RENAME};
use crate::workspace::{self, Document, Entry, EntryKind, FileError, Saved};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::{rawsession::Limits, RawSftpSession};
use russh_sftp::protocol::{File, FileAttributes, OpenFlags, StatusCode};
use sha2::{Digest, Sha256};

const READ_LIMIT: u64 = workspace::FILE_LIMIT as u64;
/// 递归删除的条目上限，与上传扫描一致
const DELETE_ENTRY_LIMIT: usize = 4096;

pub struct SshWorkspace {
    /// 保活连接；SFTP 子系统通道独立持有
    _conn: SshConnection,
    sftp: RawSftpSession,
    atomic_overwrite: bool,
    limits: Limits,
    /// canonical 工作区根（已解析链接，无尾斜杠，根目录为 "/"）
    root: String,
}

fn invalid_path() -> FileError {
    FileError::new(
        "path",
        "仅可操作工作区内的普通文件或目录，不支持链接或重定向路径",
    )
}

fn map_err(error: SftpError) -> FileError {
    match error {
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => FileError::new("not_found", "文件或目录不存在"),
            StatusCode::PermissionDenied => FileError::new("permission", "没有文件读写权限"),
            _ => FileError::new("io", format!("远程文件操作失败：{}", status.error_message)),
        },
        other => FileError::new("io", format!("远程连接失败：{other}")),
    }
}

/// revision = 内容 + mtime + 大小 的哈希；任何写入或替换都会改变它
fn revision(data: &[u8], meta: &FileAttributes) -> String {
    let mut digest = Sha256::new();
    digest.update(data);
    digest.update(meta.len().to_le_bytes());
    if let Ok(mtime) = meta.modified() {
        if let Ok(secs) = mtime.duration_since(std::time::UNIX_EPOCH) {
            digest.update(secs.as_secs().to_le_bytes());
            digest.update(secs.subsec_nanos().to_le_bytes());
        }
    }
    format!("{:x}", digest.finalize())
}

fn conflict() -> FileError {
    FileError::new(
        "conflict",
        "文件已被其他程序修改。请复制需要保留的内容后重新加载，或取消保存",
    )
}

/// 拼接 root 与已校验的相对组件（root 为 "/" 时不产生双斜杠）
fn join(root: &str, parts: &[&str]) -> String {
    let mut path = root.trim_end_matches('/').to_string();
    for part in parts {
        path.push('/');
        path.push_str(part);
    }
    if path.is_empty() {
        "/".into()
    } else {
        path
    }
}

impl SshWorkspace {
    pub async fn connect(
        device: &DeviceProfile,
        config_dir: &std::path::Path,
        path: &str,
    ) -> Result<Self, FileError> {
        let conn = SshConnection::connect(device, config_dir)
            .await
            .map_err(|e| FileError::new("io", format!("连接设备失败：{e}")))?;
        Self::from_connection(conn, path).await
    }

    /// 在已有连接上打开（运行流程复用 run 的连接，避免二次建连）
    pub async fn from_connection(conn: SshConnection, path: &str) -> Result<Self, FileError> {
        let stream = open_sftp_stream(&conn)
            .await
            .map_err(|e| FileError::new("io", format!("打开 SFTP 子系统失败：{e}")))?;
        let mut sftp = RawSftpSession::new(stream);
        let version = sftp.init().await.map_err(map_err)?;
        let has = |extension: &str| version.extensions.get(extension).is_some_and(|v| v == "1");
        let limits = if has("limits@openssh.com") {
            Limits::from(sftp.limits().await.map_err(map_err)?)
        } else {
            Limits::default()
        };
        sftp.set_limits(limits);
        let root = sftp
            .realpath(path)
            .await
            .map_err(map_err)?
            .files
            .into_iter()
            .next()
            .ok_or_else(|| FileError::new("io", "SFTP 未返回工作区路径"))?
            .filename;
        let meta = sftp.stat(&root).await.map_err(map_err)?.attrs;
        if !meta.is_dir() {
            return Err(FileError::new("path", "工作区路径不是目录"));
        }
        Ok(Self {
            _conn: conn,
            sftp,
            atomic_overwrite: has(POSIX_RENAME),
            limits,
            root,
        })
    }

    async fn lstat(&self, path: &str) -> Result<FileAttributes, FileError> {
        Ok(self.sftp.lstat(path).await.map_err(map_err)?.attrs)
    }

    async fn read_directory(&self, path: &str) -> Result<Vec<File>, FileError> {
        let handle = self.sftp.opendir(path).await.map_err(map_err)?.handle;
        let mut files = Vec::new();
        let result = loop {
            match self.sftp.readdir(&handle).await {
                Ok(names) => files.extend(
                    names
                        .files
                        .into_iter()
                        .filter(|entry| !matches!(entry.filename.as_str(), "." | "..")),
                ),
                Err(SftpError::Status(s)) if s.status_code == StatusCode::Eof => break Ok(files),
                Err(error) => break Err(map_err(error)),
            }
        };
        let closed = self.sftp.close(handle).await.map_err(map_err);
        let files = result?;
        closed?;
        Ok(files)
    }

    async fn read_bytes(&self, path: &str, limit: u64) -> Result<Vec<u8>, FileError> {
        // The response packet includes a 4-byte length, type, ID and data length.
        let packet = self.limits.packet_len.unwrap_or(256 * 1024);
        let chunk_size = self
            .limits
            .read_len
            .unwrap_or(32 * 1024)
            .min(256 * 1024)
            .min(packet.saturating_sub(13));
        if chunk_size == 0 {
            return Err(FileError::new("io", "SFTP 数据包上限过小"));
        }
        let handle = self
            .sftp
            .open(path, OpenFlags::READ, FileAttributes::empty())
            .await
            .map_err(map_err)?
            .handle;
        let mut bytes = Vec::new();
        let result = loop {
            match self
                .sftp
                .read(&handle, bytes.len() as u64, chunk_size as u32)
                .await
            {
                Ok(chunk) if chunk.data.is_empty() => break Ok(bytes),
                Ok(chunk) if bytes.len() as u64 + chunk.data.len() as u64 > limit => {
                    break Err(FileError::new("too_large", "文件超过大小上限"))
                }
                Ok(chunk) => bytes.extend_from_slice(&chunk.data),
                Err(SftpError::Status(s)) if s.status_code == StatusCode::Eof => break Ok(bytes),
                Err(error) => break Err(map_err(error)),
            }
        };
        let closed = self.sftp.close(handle).await.map_err(map_err);
        let bytes = result?;
        closed?;
        Ok(bytes)
    }

    async fn write_handle(&self, handle: String, data: &[u8]) -> Result<(), FileError> {
        let mut offset = 0;
        let written = async {
            let packet = self.limits.packet_len.unwrap_or(256 * 1024);
            // A write packet includes 25 framing bytes and the variable-length handle.
            let chunk_size = self
                .limits
                .write_len
                .unwrap_or(32 * 1024)
                .min(64 * 1024)
                .min(packet.saturating_sub(25 + handle.len() as u64));
            if chunk_size == 0 {
                return Err(FileError::new("io", "SFTP 数据包上限过小"));
            }
            for chunk in data.chunks(chunk_size as usize) {
                self.sftp
                    .write(&handle, offset, chunk.to_vec())
                    .await
                    .map_err(map_err)?;
                offset += chunk.len() as u64;
            }
            Ok::<_, FileError>(())
        }
        .await;
        let closed = self.sftp.close(handle).await.map_err(map_err);
        written?;
        closed?;
        Ok(())
    }

    async fn create_file(&self, path: &str, attrs: FileAttributes) -> Result<String, FileError> {
        Ok(self
            .sftp
            .open(
                path,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                attrs,
            )
            .await
            .map_err(map_err)?
            .handle)
    }

    /// 解析根以下的相对组件：每一级祖先必须是真实目录，目标本身不得是链接
    async fn resolve(&self, parts: &[&str]) -> Result<(String, FileAttributes), FileError> {
        for (i, part) in parts.iter().enumerate() {
            let path = join(&self.root, &parts[..=i]);
            let meta = self.lstat(&path).await?;
            if meta.is_symlink() {
                return Err(invalid_path());
            }
            if i + 1 < parts.len() && !meta.is_dir() {
                return Err(FileError::new("not_found", format!("目录不存在：{part}")));
            }
            if i + 1 == parts.len() {
                return Ok((path, meta));
            }
        }
        Err(invalid_path())
    }

    /// 解析目标所在的父目录（必须真实存在且为目录）
    async fn resolve_parent<'a>(&self, parts: &[&'a str]) -> Result<(String, &'a str), FileError> {
        let (name, parents) = parts.split_last().ok_or_else(invalid_path)?;
        for (i, _) in parents.iter().enumerate() {
            let path = join(&self.root, &parents[..=i]);
            let meta = self.lstat(&path).await?;
            if meta.is_symlink() {
                return Err(invalid_path());
            }
            if !meta.is_dir() {
                return Err(FileError::new("not_found", "目录不存在"));
            }
        }
        Ok((join(&self.root, parents), name))
    }

    pub async fn list_dir(&self, subdir: &str) -> Result<Vec<Entry>, FileError> {
        let parts = if subdir.is_empty() {
            Vec::new()
        } else {
            workspace::components(subdir)?
        };
        let path = join(&self.root, &parts);
        if !parts.is_empty() {
            let meta = self.lstat(&path).await?;
            if meta.is_symlink() || !meta.is_dir() {
                return Err(invalid_path());
            }
        }
        let mut entries = Vec::new();
        for item in self.read_directory(&path).await? {
            let name = item.filename;
            let meta = item.attrs;
            if meta.is_symlink() || (!meta.is_dir() && !meta.is_regular()) {
                continue;
            }
            entries.push(Entry {
                name,
                is_dir: meta.is_dir(),
            });
        }
        entries.sort_by(|a, b| (b.is_dir, a.name.as_str()).cmp(&(a.is_dir, b.name.as_str())));
        Ok(entries)
    }

    /// 读取原始字节（暂存下载用；limit 由调用方按 transport 策略给）
    pub async fn read_raw(&self, name: &str, limit: u64) -> Result<Vec<u8>, FileError> {
        let parts = workspace::components(name)?;
        let (path, meta) = self.resolve(&parts).await?;
        if !meta.is_regular() {
            return Err(invalid_path());
        }
        if meta.len() > limit {
            return Err(FileError::new("too_large", "文件超过大小上限"));
        }
        self.read_bytes(&path, limit).await
    }

    pub async fn read(&self, name: &str) -> Result<Document, FileError> {
        let parts = workspace::components(name)?;
        let (path, meta) = self.resolve(&parts).await?;
        if !meta.is_regular() {
            return Err(invalid_path());
        }
        if meta.len() > READ_LIMIT {
            return Err(FileError::new(
                "too_large",
                "编辑器最多支持 1 MiB，请使用外部编辑器",
            ));
        }
        let data = self.read_bytes(&path, READ_LIMIT).await?;
        workspace::decode_document(&data, revision(&data, &meta))
    }

    /// 独占创建同目录临时文件，校验旧 revision 后按服务端能力原子替换。
    pub async fn write(
        &self,
        name: &str,
        data: &[u8],
        expected_revision: &str,
    ) -> Result<Saved, FileError> {
        let parts = workspace::components(name)?;
        let (path, meta) = self.resolve(&parts).await?;
        if !meta.is_regular() {
            return Err(invalid_path());
        }
        let original = self.read_bytes(&path, READ_LIMIT).await?;
        if revision(&original, &meta) != expected_revision {
            return Err(conflict());
        }
        if !self.atomic_overwrite {
            return Err(FileError::new(
                "unsupported",
                "SFTP 服务端不支持原子替换，无法安全覆盖已有文件",
            ));
        }
        let temp = format!(
            "{}/.rr-edit-{}.tmp",
            path.rsplit_once('/').map(|(d, _)| d).unwrap_or(""),
            uuid::Uuid::new_v4()
        );
        let mut private = FileAttributes::empty();
        private.permissions = Some(0o600);
        let handle = self.create_file(&temp, private).await?;
        let commit = async {
            self.write_handle(handle, data).await?;
            let mut permissions = FileAttributes::empty();
            permissions.permissions = meta.permissions;
            self.sftp
                .setstat(&temp, permissions)
                .await
                .map_err(map_err)?;
            let written = self.lstat(&temp).await?;
            if !written.is_regular() || written.len() != data.len() as u64 {
                return Err(FileError::new("io", "SFTP 临时文件写入不完整"));
            }
            // Recheck the path including its ancestors immediately before publishing.
            let current = self.read(name).await.map_err(|error| {
                if error.code == "not_found" {
                    conflict()
                } else {
                    error
                }
            })?;
            if current.revision != expected_revision {
                return Err(conflict());
            }
            atomic_replace(&self.sftp, &temp, &path)
                .await
                .map_err(map_err)?;
            // POSIX rename preserves the file's contents, size and mtime.
            Ok(Saved {
                revision: revision(data, &written),
            })
        }
        .await;
        if commit.is_err() {
            let _ = self.sftp.remove(&temp).await;
        }
        commit
    }

    pub async fn create(&self, name: &str, kind: EntryKind) -> Result<(), FileError> {
        self.create_inner(name, kind, None).await
    }

    pub async fn create_with_content(&self, name: &str, data: &[u8]) -> Result<(), FileError> {
        self.create_inner(name, EntryKind::File, Some(data)).await
    }

    async fn create_inner(
        &self,
        name: &str,
        kind: EntryKind,
        data: Option<&[u8]>,
    ) -> Result<(), FileError> {
        let parts = workspace::components(name)?;
        let (dir, leaf) = self.resolve_parent(&parts).await?;
        let path = join(&dir, &[leaf]);
        if self.lstat(&path).await.is_ok() {
            return Err(FileError::new(
                "exists",
                format!("同名文件或目录已存在：{leaf}"),
            ));
        }
        match kind {
            EntryKind::Dir => {
                self.sftp
                    .mkdir(&path, FileAttributes::empty())
                    .await
                    .map_err(map_err)?;
            }
            EntryKind::File => {
                let handle = self.create_file(&path, FileAttributes::empty()).await?;
                self.write_handle(handle, data.unwrap_or_default()).await?;
            }
        }
        Ok(())
    }

    pub async fn rename(&self, old_name: &str, new_name: &str) -> Result<(), FileError> {
        let old_parts = workspace::components(old_name)?;
        let new_parts = workspace::components(new_name)?;
        if old_parts == new_parts {
            return Ok(());
        }
        if new_parts.starts_with(old_parts.as_slice()) {
            return Err(FileError::new("path", "不能把目录重命名到自身内部"));
        }
        let (source, _) = self.resolve(&old_parts).await?;
        let (dir, leaf) = self.resolve_parent(&new_parts).await?;
        let target = join(&dir, &[leaf]);
        if self.lstat(&target).await.is_ok() {
            return Err(FileError::new("exists", format!("目标已存在：{leaf}")));
        }
        self.sftp.rename(&source, &target).await.map_err(map_err)?;
        Ok(())
    }

    pub async fn delete(&self, name: &str) -> Result<(), FileError> {
        let parts = workspace::components(name)?;
        let (path, meta) = self.resolve(&parts).await?;
        if !meta.is_dir() {
            self.sftp.remove(&path).await.map_err(map_err)?;
            return Ok(());
        }
        // 递归删除：深度优先，链接按普通条目移除（remove_file 作用于链接自身）
        let mut budget = DELETE_ENTRY_LIMIT;
        let mut stack = vec![(path.clone(), false)];
        while let Some((current, visited)) = stack.pop() {
            if !visited {
                stack.push((current.clone(), true));
                let read = self.read_directory(&current).await?;
                for item in read {
                    budget = budget
                        .checked_sub(1)
                        .ok_or_else(|| FileError::new("io", "删除条目超过上限"))?;
                    let parts = workspace::components(&item.filename)?;
                    if parts.len() != 1 {
                        return Err(invalid_path());
                    }
                    let child = join(&current, &parts);
                    let meta = item.attrs;
                    if meta.is_dir() && !meta.is_symlink() {
                        stack.push((child, false));
                    } else {
                        self.sftp.remove(&child).await.map_err(map_err)?;
                    }
                }
            } else {
                self.sftp.rmdir(&current).await.map_err(map_err)?;
            }
        }
        let _ = path;
        Ok(())
    }

    /// 同设备原地运行的入口检查：入口必须存在、是普通文件、不是链接；
    /// 返回 canonical 工作区根（供 cd 使用）。
    pub async fn check_script_entry(&self, entry: &str) -> Result<(), FileError> {
        let parts = workspace::components(entry)
            .map_err(|_| FileError::new("path", "入口必须是工作区内的相对路径"))?;
        let (_, meta) = self.resolve(&parts).await?;
        if !meta.is_regular() {
            return Err(FileError::new("path", "入口必须是工作区内的普通文件"));
        }
        Ok(())
    }

    pub fn root(&self) -> &str {
        &self.root
    }
}
