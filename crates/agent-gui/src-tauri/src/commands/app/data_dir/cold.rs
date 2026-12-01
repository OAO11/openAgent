//! File locks are process-lifetime leases, not pid files. Never unlink the lock
//! file: a second opener would otherwise be able to lock a different inode.
use super::{migrate_sync, validate_target};
use crate::runtime::data_home::{
    data_root, data_root_env_override, default_data_root, install_local, read_pointer,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub(super) const LOCK_NAME: &str = ".openagent-data-dir.lock";
pub(super) const REQUEST_NAME: &str = ".openagent-data-dir-request.json";

#[derive(Serialize, Deserialize)]
struct Request {
    source: PathBuf,
    target: PathBuf,
}

pub(super) fn queue(default: &Path, source: &Path, target: &Path) -> Result<(), String> {
    let mut file = tempfile::NamedTempFile::new_in(default).map_err(|e| e.to_string())?;
    serde_json::to_writer(
        file.as_file_mut(),
        &Request {
            source: source.into(),
            target: target.into(),
        },
    )
    .map_err(|e| e.to_string())?;
    file.flush()
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist_noclobber(default.join(REQUEST_NAME))
        .map_err(|e| format!("不能登记迁移（可能已有待处理请求）：{e}"))?;
    Ok(())
}

fn lease(root: &Path, exclusive: bool, wait: Duration) -> Result<File, String> {
    let path = root.join(LOCK_NAME);
    fs::create_dir_all(root).map_err(|e| format!("{}：{e}", root.display()))?;
    if let Ok(meta) = path.symlink_metadata() {
        if !meta.is_file() || meta.len() != 0 {
            return Err(format!("锁文件与现有数据冲突：{}", path.display()));
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|e| format!("{}：{e}", path.display()))?;
    let until = Instant::now() + wait;
    loop {
        match if exclusive {
            file.try_lock()
        } else {
            file.try_lock_shared()
        } {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Err(format!(
                    "无法锁定 {}，请完全退出其他使用该目录的实例后重试：{error}",
                    root.display()
                ))
            }
        }
    }
}

// Called only with the default-root exclusive lease held. Consume the request
// before copying: an interrupted attempt must never replay against a dirty target.
fn consume(default: &Path, wait: Duration) -> Result<Option<String>, String> {
    let path = default.join(REQUEST_NAME);
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取迁移请求失败：{e}")),
    };
    fs::remove_file(path).map_err(|e| format!("无法领取迁移请求：{e}"))?;
    let Request { source, target } =
        serde_json::from_slice(&raw).map_err(|e| format!("迁移请求无效：{e}"))?;
    if source != read_pointer(default).unwrap_or_else(|| default.into()) {
        return Err("迁移请求的源目录已改变".into());
    }
    validate_target(&source, &target, default)?;
    let _source = (source != default)
        .then(|| lease(&source, true, wait))
        .transpose()?;
    let _target = (target != default)
        .then(|| lease(&target, true, wait))
        .transpose()?;
    validate_target(&source, &target, default)?;
    let (files, bytes) = migrate_sync(&source, &target, default)?;
    Ok(Some(format!(
        "已迁移 {files} 个文件（{bytes} 字节）到 {}。旧数据保留在 {}。",
        target.display(),
        source.display()
    )))
}

fn startup(
    default: &Path,
    wait: Duration,
    mut notify: impl FnMut(Result<String, String>),
) -> Result<Vec<File>, String> {
    loop {
        let shared = lease(default, false, wait)?;
        if !default
            .join(REQUEST_NAME)
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            let mut leases = vec![shared];
            if let Some(active) = read_pointer(default) {
                leases.push(lease(&active, false, wait)?);
            }
            return Ok(leases);
        }
        drop(shared);
        let exclusive = lease(default, true, wait)?;
        let result = consume(default, wait);
        drop(exclusive);
        match result {
            Ok(Some(message)) => notify(Ok(message)),
            Ok(None) => (), // Another cold start already claimed the request.
            Err(error) => {
                notify(Err(error));
                if default
                    .join(REQUEST_NAME)
                    .try_exists()
                    .map_err(|e| e.to_string())?
                {
                    return Err("无法清除待处理迁移请求，请检查目录权限".into());
                }
            }
        }
        // Re-acquire a shared lease *before* selecting the normal runtime root.
    }
}

#[cfg(test)]
mod tests;

pub(crate) fn prepare_startup() -> Result<(), String> {
    static LEASES: OnceLock<Vec<File>> = OnceLock::new();
    let wait = Duration::from_secs(5); // The replacement may precede the old process's exit.
    let leases = if install_local() || data_root_env_override().is_some() {
        // Pinned launches never read pending requests, including developer overrides.
        vec![lease(&data_root().ok_or("无法定位数据目录")?, false, wait)?]
    } else {
        startup(
            &default_data_root().ok_or("无法定位数据目录")?,
            wait,
            |result| {
                let msg = result.unwrap_or_else(|e| format!("迁移未完成，继续使用原数据目录：{e}"));
                rfd::MessageDialog::new()
                    .set_title("openAgent 数据目录")
                    .set_description(msg)
                    .show();
            },
        )?
    };
    LEASES
        .set(leases)
        .map_err(|_| "重复初始化数据目录".to_string())
}
