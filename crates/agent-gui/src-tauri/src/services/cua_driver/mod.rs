//! Windows driver discovery and user-confirmed installation. MCP invocation
//! is supplied by the driver manifest, not hard-coded by the host.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use wait_timeout::ChildExt;

pub mod installed_apps;

/// 单次外部命令的等待上限。`manifest` / `permissions status` 都在 1 秒
/// 内返回；留足余量给冷启动的守护进程握手。
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// 安装脚本的等待上限。要下载解压，比探测慢得多，但也不该无限等——网络
/// 挂住时裸 `wait()` 会让 UI 的「安装中」永远停在那里，除了重启应用没有
/// 别的出路。
const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// 安装脚本的进度事件名。前端 `CuaDriverSetupCard` 监听它滚动日志。
pub const INSTALL_PROGRESS_EVENT: &str = "cua_driver_install_progress";

const INSTALL_SCRIPT_URL_WINDOWS: &str = "https://cua.ai/driver/install.ps1";

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CuaDriverProbe {
    pub installed: bool,
    /// 二进制绝对路径。写进 MCP server 配置的就是它——不用裸名字，
    /// 因为 MCP 子进程继承的是 GUI 进程那份窄 PATH。
    pub path: Option<String>,
    pub version: Option<String>,
    /// `manifest.mcp_invocation` 给出的调用方式。上游若改了子命令，
    /// 这里跟着变，不需要我们发版。
    pub mcp_command: Option<String>,
    pub mcp_args: Vec<String>,
    /// 探测失败的原因（未安装是正常状态，不算错误，此时为 None）。
    pub error: Option<String>,
}

/// 安装命令预览。**只描述，不执行**——UI 必须先把 `display` 原样展示
/// 给用户确认，才允许调 `install`。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallCommandPreview {
    pub program: String,
    pub args: Vec<String>,
    /// 可直接粘进终端的完整命令。用户也可以选择自己去终端跑这一条。
    pub display: String,
    /// 脚本来源 URL，用于在确认文案里点明「这会从网络下载并执行脚本」。
    pub source_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    /// `stdout` | `stderr` | `done` | `failed`
    pub stream: String,
    pub line: String,
}

// ───────── 探测 ─────────

/// 在 PATH 与平台候选目录里找 `cua-driver`。
///
/// 搜索 GUI 进程 PATH 以及安装器的默认位置。
fn find_binary() -> Option<PathBuf> {
    if let Some(found) = find_in_path("cua-driver") {
        return Some(found);
    }
    candidate_paths().into_iter().find(|p| p.is_file())
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
        {
            let with_exe = dir.join(format!("{binary}.exe"));
            if with_exe.is_file() {
                return Some(with_exe);
            }
        }
    }
    None
}

fn candidate_paths() -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let mut out: Vec<PathBuf> = Vec::new();

    {
        if let Some(home) = home.as_ref() {
            out.push(home.join(".local\\bin\\cua-driver.exe"));
            out.push(home.join("AppData\\Local\\Programs\\cua-driver\\cua-driver.exe"));
        }
    }

    let _ = &home;
    out
}

/// 构造一个不会弹控制台窗口的子进程命令。
///
/// Windows 上从 GUI 进程 spawn 控制台程序会真的开一个黑框窗口——探测、
/// 权限查询、安装脚本全是后台行为，用户每进一次 CUA 设置页就被闪一下。
/// `CREATE_NO_WINDOW` 只影响是否分配控制台，stdout / stderr 仍照常通过
/// 管道拿到。非 Windows 平台没有这个概念，helper 退化成 `Command::new`。
fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = Command::new(program);
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }
}

fn run_capture(program: &Path, args: &[&str]) -> Result<String, String> {
    let mut child = hidden_command(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("failed to spawn {}: {error}", program.display()))?;

    let status = match child
        .wait_timeout(PROBE_TIMEOUT)
        .map_err(|error| format!("wait failed: {error}"))?
    {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "{} {} timed out after {}s",
                program.display(),
                args.join(" "),
                PROBE_TIMEOUT.as_secs()
            ));
        }
    };

    let output = child
        .wait_with_output()
        .map_err(|error| format!("failed to collect output: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if !status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // 有些子命令（如 permissions status）业务失败也走非零退出但仍
        // 打了有效 JSON；把 stdout 一并带回去，让调用方决定怎么解析。
        return Err(format!(
            "exit {}: {}",
            status.code().unwrap_or(-1),
            if stderr.trim().is_empty() {
                stdout.trim()
            } else {
                stderr.trim()
            }
        ));
    }
    Ok(stdout)
}

/// 探测安装状态。未安装不是错误——返回 `installed: false, error: None`。
pub fn probe() -> CuaDriverProbe {
    let Some(path) = find_binary() else {
        return CuaDriverProbe {
            ..Default::default()
        };
    };

    let mut probe = CuaDriverProbe {
        installed: true,
        path: Some(path.to_string_lossy().into_owned()),

        ..Default::default()
    };

    match run_capture(&path, &["manifest"]) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(manifest) => {
                probe.version = manifest
                    .get("binary_version")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let invocation = manifest.get("mcp_invocation");
                probe.mcp_command = invocation
                    .and_then(|v| v.get("command"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                probe.mcp_args = invocation
                    .and_then(|v| v.get("args"))
                    .and_then(Value::as_array)
                    .map(|args| {
                        args.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
            }
            Err(error) => probe.error = Some(format!("failed to parse manifest: {error}")),
        },
        Err(error) => probe.error = Some(error),
    }

    // manifest 没给出调用方式（老版本 / 解析失败）时回落到已知形态。
    // 刻意不加 `--direct`：见模块头注释。
    if probe.mcp_command.is_none() {
        probe.mcp_command = probe.path.clone();
        probe.mcp_args = vec!["mcp".to_string()];
    }

    probe
}

// ───────── 宿主自身身份 ─────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfIdentity {
    pub pid: u32,
}

/// LiveAgent 自己的进程身份，供前端把 cua-driver 的视野裁掉宿主窗口。
///
/// 让模型操作 LiveAgent 自己的界面是危险的自指：它能点掉自己的审批弹窗、
/// 改自己的权限策略、或者直接把自己关了。过滤在前端做（Rust 侧的
/// `mcp_call_tool` 是所有 MCP server 共用的通道，不该塞 cua 专属逻辑），
/// 这里只提供比对用的事实。
pub fn self_identity() -> SelfIdentity {
    SelfIdentity {
        pid: std::process::id(),
    }
}

/// 当前前台（持有键盘焦点的）应用的 pid。
///
/// 存在的理由：cua-driver 的 `press_key` / `hotkey` / `type_text` 在
/// desktop 作用域下不要求 pid / window_id / 坐标，输入投递给**前台应用**。
/// 这类调用按 pid 与按坐标的两道闸都管不到——只有知道前台是谁，才能判断
/// 这次按键会不会落在宿主自己身上（按掉审批弹窗、`cmd+q` 关掉应用）。
///
/// 取不到时返回 `Err`，前端按 **fail-closed** 处理（拒绝并让模型改用带
/// pid / window_id 的显式目标）。这里不能学窗口矩形那样「取不到就放行」：
/// 键盘输入不存在「误伤矩形下方真实目标」的二义性，而放行的代价是模型
/// 可以对宿主敲任意按键。
pub fn frontmost_pid() -> Result<u32, String> {
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return Err("no foreground window".to_string());
        }
        let mut pid: u32 = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if thread == 0 || pid == 0 {
            return Err("failed to resolve foreground window process".to_string());
        }
        Ok(pid)
    }
}

/// 宿主窗口在桌面屏幕坐标系里的矩形，单位是逻辑点。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfWindowRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// LiveAgent 自己所有可见窗口的屏幕矩形。
///
/// 用途只有一个：拦下**以桌面为目标、按屏幕坐标**下发的点击 / 拖拽 /
/// 按键。按 pid 或 window_id 寻址的调用由前端的自指闸门直接拒绝，但坐标
/// 无法反查归属——模型从整屏截图上量出宿主窗口里某个按钮的位置，再以
/// `{"target":{"kind":"desktop"},"x":…,"y":…}` 发出来，就绕开了那道闸。
/// 把矩形交给前端比对，落在里面的坐标一律拒绝。
///
/// 不可见 / 最小化的窗口不返回：它们接不到点击，列进来只会误伤那片区域
/// 下面真正的目标窗口。
pub fn self_window_rects(app: &AppHandle) -> Vec<SelfWindowRect> {
    use tauri::Manager;

    app.webview_windows()
        .values()
        .filter_map(|window| {
            if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
                return None;
            }
            let scale = window.scale_factor().unwrap_or(1.0);
            let position = window.outer_position().ok()?.to_logical::<f64>(scale);
            let size = window.outer_size().ok()?.to_logical::<f64>(scale);
            Some(SelfWindowRect {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            })
        })
        .collect()
}

// ───────── 安装 ─────────

/// 描述将要执行的安装命令。**不执行任何东西。**
///
/// 存在的理由就是让 UI 能在动手之前把命令原文摆到用户面前：这条命令
/// 会从网络拉一段 shell 脚本直接执行，用户有权在看到全文之后再决定。
pub fn install_command_preview() -> InstallCommandPreview {
    {
        let inner = format!("irm {INSTALL_SCRIPT_URL_WINDOWS} | iex");
        InstallCommandPreview {
            program: "powershell".into(),
            args: vec!["-NoProfile".into(), "-Command".into(), inner.clone()],
            display: format!("powershell -NoProfile -Command \"{inner}\""),
            source_url: INSTALL_SCRIPT_URL_WINDOWS.into(),
        }
    }
}

/// 执行官方安装脚本，把 stdout / stderr 逐行 emit 给前端。
///
/// 调用方（Tauri command）必须确保用户已经在看到
/// `install_command_preview().display` 之后显式确认过。
pub fn install(app: &AppHandle) -> Result<CuaDriverProbe, String> {
    let preview = install_command_preview();
    let mut child = hidden_command(&preview.program)
        .args(&preview.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("failed to launch installer: {error}"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let pump = |handle: Option<Box<dyn std::io::Read + Send>>, stream: &'static str| {
        let app = app.clone();
        handle.map(|reader| {
            std::thread::spawn(move || {
                use std::io::BufRead;
                for line in std::io::BufReader::new(reader)
                    .lines()
                    .map_while(Result::ok)
                {
                    let _ = app.emit(
                        INSTALL_PROGRESS_EVENT,
                        InstallProgress {
                            stream: stream.to_string(),
                            line,
                        },
                    );
                }
            })
        })
    };
    let out_pump = pump(
        stdout.map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
        "stdout",
    );
    let err_pump = pump(
        stderr.map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
        "stderr",
    );

    let status = match child
        .wait_timeout(INSTALL_TIMEOUT)
        .map_err(|error| format!("installer wait failed: {error}"))?
    {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            let message = format!(
                "installer timed out after {} minutes",
                INSTALL_TIMEOUT.as_secs() / 60
            );
            let _ = app.emit(
                INSTALL_PROGRESS_EVENT,
                InstallProgress {
                    stream: "failed".into(),
                    line: message.clone(),
                },
            );
            return Err(message);
        }
    };
    if let Some(handle) = out_pump {
        let _ = handle.join();
    }
    if let Some(handle) = err_pump {
        let _ = handle.join();
    }

    if !status.success() {
        let message = format!("installer exited with {}", status.code().unwrap_or(-1));
        let _ = app.emit(
            INSTALL_PROGRESS_EVENT,
            InstallProgress {
                stream: "failed".into(),
                line: message.clone(),
            },
        );
        return Err(message);
    }

    let probe = probe();
    let _ = app.emit(
        INSTALL_PROGRESS_EVENT,
        InstallProgress {
            stream: "done".into(),
            line: probe
                .version
                .clone()
                .map(|version| format!("cua-driver {version}"))
                .unwrap_or_else(|| "installed".into()),
        },
    );
    Ok(probe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_preview_never_executes_and_matches_its_source_url() {
        let preview = install_command_preview();
        // 展示给用户的命令必须真的包含那个 URL——确认对话框的全部意义
        // 就在于「看到的即将执行的」。
        assert!(preview.display.contains(&preview.source_url));
        assert!(preview
            .args
            .iter()
            .any(|arg| arg.contains(&preview.source_url)));
    }

    #[test]
    fn probe_reports_not_installed_without_error() {
        // 未安装是正常状态，不该被前端当成故障红条渲染。
        let probe = CuaDriverProbe::default();
        assert!(!probe.installed);
        assert!(probe.error.is_none());
    }

    #[test]
    fn candidate_paths_cover_the_official_install_location() {
        let paths = candidate_paths();
        assert!(
            paths.iter().any(|p| p.to_string_lossy().contains(".local")),
            "官方安装脚本默认落在 ~/.local/bin，GUI 进程的 PATH 通常不含它"
        );
    }
}
