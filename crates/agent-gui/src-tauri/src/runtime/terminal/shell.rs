use portable_pty::CommandBuilder;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::runtime::platform::{expand_tilde_path, strip_windows_verbatim_prefix};
use crate::runtime::process::configure_child_process_group;

use super::*;

pub(crate) fn terminate_terminal_entry(entry: &Arc<TerminalSessionEntry>) {
    match &entry.backend {
        TerminalSessionBackend::Local { child, .. } => {
            let pid = entry.record.lock().ok().and_then(|record| record.pid);
            terminate_process_tree_best_effort(pid);
            if let Ok(mut child) = child.lock() {
                let _ = child.kill();
            }
        }
    }
}

pub(crate) fn terminate_process_tree_best_effort(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    if pid == 0 {
        return;
    }

    {
        // `taskkill` is a console app; hide its window so app exit stays clean.
        let mut command = std::process::Command::new("taskkill");
        configure_child_process_group(&mut command);
        let _ = command
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

pub(crate) fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

pub(crate) fn canonicalize_workdir(workdir: &str) -> Result<PathBuf, String> {
    let raw = workdir.trim();
    if raw.is_empty() {
        return Err("workdir is required".to_string());
    }
    let path = expand_tilde_path(raw);
    if !path.is_absolute() {
        return Err(format!("workdir must be absolute: {workdir}"));
    }
    let metadata = fs::metadata(&path).map_err(|_| format!("workdir does not exist: {workdir}"))?;
    if !metadata.is_dir() {
        return Err(format!("workdir must be a directory: {workdir}"));
    }
    let canonical =
        fs::canonicalize(&path).map_err(|err| format!("failed to canonicalize workdir: {err}"))?;
    Ok(strip_windows_verbatim_prefix(canonical))
}

/// Canonicalize `workdir` and assert it stays inside `project_root`.
///
/// Both sides are canonicalized before comparison so symlinks, `..` segments and
/// variations in Windows path casing and separators
/// cannot be used to escape the project. Pane layout JSON is not an authorization
/// credential: a caller may name any cwd/project pair, so containment has to be
/// re-derived from the filesystem here rather than trusted from the request.
pub(crate) fn canonicalize_workdir_within(
    workdir: &str,
    project_root: &str,
) -> Result<PathBuf, String> {
    let root_raw = project_root.trim();
    if root_raw.is_empty() {
        return Err("project_path_key is required".to_string());
    }
    let root = canonicalize_workdir(root_raw)
        .map_err(|err| format!("project root is not a usable directory: {err}"))?;
    let canonical = canonicalize_workdir(workdir)?;
    if canonical == root || canonical.starts_with(&root) {
        return Ok(canonical);
    }
    Err(format!(
        "workdir is outside the current project: {} is not inside {}",
        canonical.display(),
        root.display()
    ))
}

pub(crate) fn is_program_on_path(program: &str) -> bool {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        if dir.join(program).is_file() {
            return true;
        }
    }
    false
}

pub(crate) fn scrub_terminal_shell_env(cmd: &mut CommandBuilder) {
    for key in ["npm_config_prefix", "NPM_CONFIG_PREFIX"] {
        cmd.env_remove(key);
    }
}

pub(crate) fn configure_terminal_shell_env(cmd: &mut CommandBuilder) {
    scrub_terminal_shell_env(cmd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
}

pub(crate) struct ShellSpec {
    pub(crate) label: String,
    pub(crate) command: String,
    pub(crate) args: Vec<String>,
}

pub(crate) fn resolve_shell(shell: Option<String>) -> Result<ShellSpec, String> {
    let requested = shell
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "default".to_string());

    {
        let powershell_args = vec![
            "-NoLogo".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
        ];
        match requested.as_str() {
            "pwsh" => Ok(ShellSpec {
                label: "PowerShell 7".to_string(),
                command: "pwsh.exe".to_string(),
                args: powershell_args,
            }),
            "powershell" | "default" => Ok(ShellSpec {
                label: "PowerShell".to_string(),
                command: "powershell.exe".to_string(),
                args: powershell_args,
            }),
            "cmd" => Ok(ShellSpec {
                label: "Cmd".to_string(),
                command: "cmd.exe".to_string(),
                args: Vec::new(),
            }),
            other => Err(format!("unsupported Windows terminal shell: {other}")),
        }
    }
}

pub fn terminal_shell_options() -> TerminalShellOptionsResponse {
    {
        let mut options = vec![
            TerminalShellOption {
                id: "powershell".to_string(),
                label: "PowerShell".to_string(),
                command: "powershell.exe".to_string(),
            },
            TerminalShellOption {
                id: "cmd".to_string(),
                label: "Cmd".to_string(),
                command: "cmd.exe".to_string(),
            },
        ];
        if is_program_on_path("pwsh.exe") {
            options.insert(
                0,
                TerminalShellOption {
                    id: "pwsh".to_string(),
                    label: "PowerShell 7".to_string(),
                    command: "pwsh.exe".to_string(),
                },
            );
        }
        TerminalShellOptionsResponse {
            default_shell: "powershell".to_string(),
            options,
        }
    }
}
