//! "Open in editor": detects the code editors installed on this machine and
//! opens workspace files or folders (optionally at a line) in one of them.
//!
//! Detection is data-driven: `EDITOR_SPECS` lists every supported editor with
//! Windows install
//! directories, App Paths, and CLI launchers on PATH. All filesystem, PATH and
//! registry lookups go through `EditorProbe`, so the detection table and the
//! command construction are unit-tested without touching the host. Results are
//! cached for the session; a refresh request re-runs detection.
//!
//! Launching never goes through a shell: the program and every argument are
//! passed to `Command` separately, so paths are never interpolated into a
//! command string.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;

use crate::commands::fs::{resolve_workspace_launch_target, FsCommandError};

/// How an editor's launcher takes a line (and column) to jump to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EditorFamily {
    /// VS Code and its forks: `--goto <path>:<line>[:<column>]`.
    VsCode,
    /// Zed and Sublime Text: `<path>:<line>[:<column>]`.
    PathSuffix,
    /// JetBrains launchers: `--line <line> [--column <column>] <path>`.
    JetBrains,
}

/// Base directory of a Windows install location.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WinBase {
    LocalAppData,
    ProgramFiles,
    ProgramFilesX86,
}

impl WinBase {
    fn env_key(self) -> &'static str {
        match self {
            WinBase::LocalAppData => "LOCALAPPDATA",
            WinBase::ProgramFiles => "ProgramFiles",
            WinBase::ProgramFilesX86 => "ProgramFiles(x86)",
        }
    }
}

struct EditorSpec {
    id: &'static str,
    name: &'static str,
    family: EditorFamily,
    /// Windows install locations, relative to their base directory.
    windows_paths: &'static [(WinBase, &'static str)],
    /// Executable names registered under the Windows "App Paths" key.
    windows_app_paths: &'static [&'static str],
    /// JetBrains installs under `%ProgramFiles%\JetBrains\<prefix> <version>\bin\<exe>`.
    windows_jetbrains: Option<(&'static str, &'static str)>,
    /// Launcher commands looked up on PATH (and the platform's extra CLI
    /// directories). Windows also tries `.exe`, `.cmd` and `.bat`.
    commands: &'static [&'static str],
}

macro_rules! jetbrains_ide {
    ($id:literal, $name:literal, $launcher:literal, $win_prefix:literal, $win_exe:literal, [$($cmd:literal),+]) => {
        EditorSpec {
            id: $id,
            name: $name,
            family: EditorFamily::JetBrains,
            windows_paths: &[],
            windows_app_paths: &[$win_exe],
            windows_jetbrains: Some(($win_prefix, $win_exe)),
            commands: &[$($cmd),+, $launcher],
        }
    };
}

/// Every supported editor, in default preference order: the first detected
/// one is the default "Open in" target until the user picks another.
static EDITOR_SPECS: &[EditorSpec] = &[
    EditorSpec {
        id: "vscode",
        name: "VS Code",
        family: EditorFamily::VsCode,
        windows_paths: &[
            (
                WinBase::LocalAppData,
                r"Programs\Microsoft VS Code\Code.exe",
            ),
            (WinBase::ProgramFiles, r"Microsoft VS Code\Code.exe"),
        ],
        windows_app_paths: &["Code.exe"],
        windows_jetbrains: None,
        commands: &["code"],
    },
    EditorSpec {
        id: "cursor",
        name: "Cursor",
        family: EditorFamily::VsCode,
        windows_paths: &[
            (WinBase::LocalAppData, r"Programs\cursor\Cursor.exe"),
            (WinBase::ProgramFiles, r"Cursor\Cursor.exe"),
        ],
        windows_app_paths: &["Cursor.exe"],
        windows_jetbrains: None,
        commands: &["cursor"],
    },
    EditorSpec {
        id: "windsurf",
        name: "Windsurf",
        family: EditorFamily::VsCode,
        windows_paths: &[
            (WinBase::LocalAppData, r"Programs\Windsurf\Windsurf.exe"),
            (WinBase::ProgramFiles, r"Windsurf\Windsurf.exe"),
        ],
        windows_app_paths: &["Windsurf.exe"],
        windows_jetbrains: None,
        commands: &["windsurf"],
    },
    EditorSpec {
        id: "zed",
        name: "Zed",
        family: EditorFamily::PathSuffix,
        windows_paths: &[
            (WinBase::LocalAppData, r"Programs\Zed\bin\zed.exe"),
            (WinBase::LocalAppData, r"Programs\Zed\Zed.exe"),
        ],
        windows_app_paths: &[],
        windows_jetbrains: None,
        commands: &["zed"],
    },
    EditorSpec {
        id: "sublime",
        name: "Sublime Text",
        family: EditorFamily::PathSuffix,
        windows_paths: &[
            (WinBase::ProgramFiles, r"Sublime Text\subl.exe"),
            (WinBase::ProgramFiles, r"Sublime Text 3\subl.exe"),
        ],
        windows_app_paths: &["sublime_text.exe"],
        windows_jetbrains: None,
        commands: &["subl"],
    },
    EditorSpec {
        id: "vscode-insiders",
        name: "VS Code Insiders",
        family: EditorFamily::VsCode,
        windows_paths: &[
            (
                WinBase::LocalAppData,
                r"Programs\Microsoft VS Code Insiders\Code - Insiders.exe",
            ),
            (
                WinBase::ProgramFiles,
                r"Microsoft VS Code Insiders\Code - Insiders.exe",
            ),
        ],
        windows_app_paths: &[],
        windows_jetbrains: None,
        commands: &["code-insiders"],
    },
    jetbrains_ide!(
        "intellij-idea",
        "IntelliJ IDEA",
        "idea",
        "IntelliJ IDEA",
        "idea64.exe",
        [
            "intellij-idea-ultimate",
            "intellij-idea-community",
            "idea64"
        ]
    ),
    jetbrains_ide!(
        "webstorm",
        "WebStorm",
        "webstorm",
        "WebStorm",
        "webstorm64.exe",
        ["webstorm64"]
    ),
    jetbrains_ide!(
        "pycharm",
        "PyCharm",
        "pycharm",
        "PyCharm",
        "pycharm64.exe",
        ["pycharm-professional", "pycharm-community", "pycharm64"]
    ),
    jetbrains_ide!(
        "goland",
        "GoLand",
        "goland",
        "GoLand",
        "goland64.exe",
        ["goland64"]
    ),
    jetbrains_ide!(
        "clion",
        "CLion",
        "clion",
        "CLion",
        "clion64.exe",
        ["clion64"]
    ),
    jetbrains_ide!(
        "rustrover",
        "RustRover",
        "rustrover",
        "RustRover",
        "rustrover64.exe",
        ["rustrover64"]
    ),
];

fn spec_by_id(id: &str) -> Option<&'static EditorSpec> {
    EDITOR_SPECS.iter().find(|spec| spec.id == id)
}

/// Host lookups used by detection; the real implementation reads the
/// filesystem, environment and (on Windows) the registry.
pub(crate) trait EditorProbe {
    fn is_file(&self, path: &Path) -> bool;
    /// Entry names of a directory (empty when it is missing).
    fn list_dir(&self, path: &Path) -> Vec<String>;
    /// A directory-valued environment variable such as `LOCALAPPDATA`.
    fn env_dir(&self, key: &str) -> Option<PathBuf>;
    /// Absolute PATH entries (relative entries are dropped by the caller).
    fn path_dirs(&self) -> Vec<PathBuf>;
    /// Windows "App Paths" registration of an executable name.
    fn windows_app_path(&self, exe: &str) -> Option<PathBuf>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DetectedEditor {
    spec: &'static EditorSpec,
    install: PathBuf,
}

impl PartialEq for EditorSpec {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl Eq for EditorSpec {}
impl std::fmt::Debug for EditorSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.id)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorInfo {
    pub id: String,
    pub name: String,
}

impl DetectedEditor {
    fn info(&self) -> EditorInfo {
        EditorInfo {
            id: self.spec.id.to_string(),
            name: self.spec.name.to_string(),
        }
    }
}

/// Joins a backslash-separated Windows relative path segment by segment, so
/// the table reads naturally and the detection logic is testable anywhere.
fn join_windows_relative(base: &Path, relative: &str) -> PathBuf {
    relative
        .split('\\')
        .filter(|segment| !segment.is_empty())
        .fold(base.to_path_buf(), |path, segment| path.join(segment))
}

/// Extra CLI directories a GUI-launched process may not have on PATH
/// (including JetBrains Toolbox scripts).
fn extra_command_dirs(probe: &dyn EditorProbe) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(local) = probe.env_dir(WinBase::LocalAppData.env_key()) {
        dirs.push(join_windows_relative(&local, r"JetBrains\Toolbox\scripts"));
    }
    dirs
}

fn command_dirs(probe: &dyn EditorProbe) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in probe
        .path_dirs()
        .into_iter()
        .chain(extra_command_dirs(probe))
    {
        // Never resolve launchers relative to the current directory.
        if dir.is_absolute() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

fn command_file_names(command: &str) -> Vec<String> {
    [".exe", ".cmd", ".bat"]
        .iter()
        .map(|ext| format!("{command}{ext}"))
        .collect()
}

fn find_command(probe: &dyn EditorProbe, dirs: &[PathBuf], commands: &[&str]) -> Option<PathBuf> {
    for command in commands {
        for dir in dirs {
            for file_name in command_file_names(command) {
                let candidate = dir.join(file_name);
                if probe.is_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn detect_windows_install(probe: &dyn EditorProbe, spec: &EditorSpec) -> Option<PathBuf> {
    for (base, relative) in spec.windows_paths {
        if let Some(base_dir) = probe.env_dir(base.env_key()) {
            let candidate = join_windows_relative(&base_dir, relative);
            if probe.is_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    for exe in spec.windows_app_paths {
        if let Some(candidate) = probe.windows_app_path(exe) {
            if probe.is_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    let (prefix, exe) = spec.windows_jetbrains?;
    for base in [WinBase::ProgramFiles, WinBase::ProgramFilesX86] {
        let Some(base_dir) = probe.env_dir(base.env_key()) else {
            continue;
        };
        let vendor_dir = base_dir.join("JetBrains");
        let mut installs: Vec<String> = probe
            .list_dir(&vendor_dir)
            .into_iter()
            .filter(|name| name.starts_with(prefix))
            .collect();
        // "<Product> 2024.3" sorts after "<Product> 2023.1": newest first.
        installs.sort_by(|a, b| b.cmp(a));
        for install in installs {
            let candidate = vendor_dir.join(install).join("bin").join(exe);
            if probe.is_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Detects the installed editors, in `EDITOR_SPECS` order.
pub(crate) fn detect_editors(probe: &dyn EditorProbe) -> Vec<DetectedEditor> {
    let dirs = command_dirs(probe);
    EDITOR_SPECS
        .iter()
        .filter_map(|spec| {
            let install = detect_windows_install(probe, spec)
                .or_else(|| find_command(probe, &dirs, spec.commands))?;
            Some(DetectedEditor { spec, install })
        })
        .collect()
}

/// Program plus argument vector for one launch; never a shell string.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LaunchPlan {
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct EditorLocation {
    pub line: Option<u32>,
    pub column: Option<u32>,
}

fn path_with_suffix(target: &Path, line: u32, column: Option<u32>) -> OsString {
    let mut value = target.as_os_str().to_os_string();
    value.push(format!(":{line}"));
    if let Some(column) = column {
        value.push(format!(":{column}"));
    }
    value
}

fn editor_args(family: EditorFamily, target: &Path, location: EditorLocation) -> Vec<OsString> {
    let Some(line) = location.line else {
        return vec![target.as_os_str().to_os_string()];
    };
    let column = location.column;
    match family {
        EditorFamily::VsCode => vec!["--goto".into(), path_with_suffix(target, line, column)],
        EditorFamily::PathSuffix => vec![path_with_suffix(target, line, column)],
        EditorFamily::JetBrains => {
            let mut args: Vec<OsString> = vec!["--line".into(), line.to_string().into()];
            if let Some(column) = column {
                args.push("--column".into());
                args.push(column.to_string().into());
            }
            args.push(target.as_os_str().to_os_string());
            args
        }
    }
}

/// Builds the command that opens `target` in `editor`. Folders never carry a
/// line; a zero line or column is treated as absent.
pub(crate) fn build_launch_plan(
    editor: &DetectedEditor,
    target: &Path,
    is_dir: bool,
    location: EditorLocation,
) -> LaunchPlan {
    let line = location.line.filter(|line| *line > 0 && !is_dir);
    let location = EditorLocation {
        line,
        column: line.and(location.column.filter(|column| *column > 0)),
    };
    let family = editor.spec.family;
    LaunchPlan {
        program: editor.install.clone(),
        args: editor_args(family, target, location),
    }
}

struct SystemProbe;

impl EditorProbe for SystemProbe {
    fn is_file(&self, path: &Path) -> bool {
        path.is_file()
    }

    fn list_dir(&self, path: &Path) -> Vec<String> {
        std::fs::read_dir(path)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn env_dir(&self, key: &str) -> Option<PathBuf> {
        std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    }

    fn path_dirs(&self) -> Vec<PathBuf> {
        std::env::var_os("PATH")
            .map(|value| std::env::split_paths(&value).collect())
            .unwrap_or_default()
    }

    fn windows_app_path(&self, exe: &str) -> Option<PathBuf> {
        {
            windows_registry::app_path(exe)
        }
    }
}

mod windows_registry {
    use std::path::PathBuf;
    use windows_sys::Win32::Foundation::NO_ERROR;
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_default_value(root: HKEY, key: &str) -> Option<String> {
        let key = wide(key);
        let mut buffer = vec![0u16; 1024];
        let mut size = (buffer.len() * 2) as u32;
        // A null value name reads the key's default value; RRF_RT_REG_SZ
        // also accepts REG_EXPAND_SZ and expands it.
        let status = unsafe {
            RegGetValueW(
                root,
                key.as_ptr(),
                std::ptr::null(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status != NO_ERROR {
            return None;
        }
        let length = (size as usize / 2).min(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..length]);
        Some(
            text.trim_end_matches('\0')
                .trim()
                .trim_matches('"')
                .to_string(),
        )
    }

    pub(super) fn app_path(exe: &str) -> Option<PathBuf> {
        let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}");
        [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .find_map(|root| read_default_value(root, &key))
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    }
}

type EditorCache = Mutex<Option<Arc<Vec<DetectedEditor>>>>;

static DETECTED_EDITORS: OnceLock<EditorCache> = OnceLock::new();

fn detected_editors(refresh: bool) -> Arc<Vec<DetectedEditor>> {
    let cache = DETECTED_EDITORS.get_or_init(|| Mutex::new(None));
    if !refresh {
        if let Some(editors) = cache.lock().ok().and_then(|guard| guard.clone()) {
            return editors;
        }
    }
    // Detect outside the lock; a concurrent first call at worst detects twice.
    let editors = Arc::new(detect_editors(&SystemProbe));
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(editors.clone());
    }
    editors
}

fn spawn_launch_plan(plan: &LaunchPlan) -> Result<(), String> {
    let mut command = Command::new(&plan.program);
    command
        .args(&plan.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Own process group on Unix (an editor started here must not share our
    // signals); no console window for `.cmd` launchers on Windows.
    crate::runtime::process::configure_child_process_group(&mut command);
    crate::runtime::process::spawn_and_reap(&mut command)
        .map(|_| ())
        .map_err(|error| format!("Failed to start the editor: {error}"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorOpenResponse {
    pub editor_id: String,
    pub kind: String,
}

fn editor_open_path_sync(
    editor_id: &str,
    workdir: &str,
    path: &str,
    location: EditorLocation,
) -> Result<EditorOpenResponse, FsCommandError> {
    if spec_by_id(editor_id).is_none() {
        return Err(FsCommandError::other(format!(
            "Unknown editor: {editor_id}"
        )));
    }
    let target = resolve_workspace_launch_target(workdir, path)?;
    let editors = detected_editors(false);
    let editor = editors
        .iter()
        .find(|editor| editor.spec.id == editor_id)
        .ok_or_else(|| {
            FsCommandError::other(format!(
                "{} is not installed on this device",
                spec_by_id(editor_id).map_or(editor_id, |spec| spec.name)
            ))
        })?;
    // Editors do not understand `\\?\` verbatim paths from canonicalize.
    let target_path = crate::runtime::platform::strip_windows_verbatim_prefix(target.path);
    let plan = build_launch_plan(editor, &target_path, target.is_dir, location);
    spawn_launch_plan(&plan).map_err(FsCommandError::other)?;
    Ok(EditorOpenResponse {
        editor_id: editor_id.to_string(),
        kind: if target.is_dir { "dir" } else { "file" }.to_string(),
    })
}

/// Lists the editors installed on this device, in default preference order.
/// Detection runs once per session on a blocking thread; `refresh` re-runs it.
#[tauri::command(rename_all = "snake_case")]
pub async fn editor_list(refresh: Option<bool>) -> Result<Vec<EditorInfo>, String> {
    let refresh = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        detected_editors(refresh)
            .iter()
            .map(DetectedEditor::info)
            .collect()
    })
    .await
    .map_err(|e| format!("editor_list join failed: {e}"))
}

/// Opens a workspace file or folder (`path` relative to `workdir`; empty for
/// the workspace root) in the given editor, optionally at a line and column.
#[tauri::command(rename_all = "snake_case")]
pub async fn editor_open_path(
    editor_id: String,
    workdir: String,
    path: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<EditorOpenResponse, FsCommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        editor_open_path_sync(&editor_id, &workdir, &path, EditorLocation { line, column })
    })
    .await
    .map_err(|e| FsCommandError::other(format!("editor_open_path join failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    /// In-memory host: the listed files and directories exist, nothing else.
    #[derive(Default)]
    struct FakeProbe {
        files: BTreeSet<PathBuf>,
        dirs: BTreeSet<PathBuf>,
        env: BTreeMap<String, PathBuf>,
        path: Vec<PathBuf>,
        app_paths: BTreeMap<String, PathBuf>,
    }

    impl FakeProbe {
        fn file(mut self, path: &str) -> Self {
            self.files.insert(PathBuf::from(path));
            self
        }
        fn dir(mut self, path: &str) -> Self {
            self.dirs.insert(PathBuf::from(path));
            self
        }
        fn env(mut self, key: &str, value: &str) -> Self {
            self.env.insert(key.to_string(), PathBuf::from(value));
            self
        }
        fn path_dir(mut self, dir: &str) -> Self {
            self.path.push(PathBuf::from(dir));
            self
        }
        fn app_path(mut self, exe: &str, path: &str) -> Self {
            self.app_paths.insert(exe.to_string(), PathBuf::from(path));
            self
        }
    }

    impl EditorProbe for FakeProbe {
        fn is_file(&self, path: &Path) -> bool {
            self.files.contains(path)
        }
        fn list_dir(&self, path: &Path) -> Vec<String> {
            self.dirs
                .iter()
                .filter(|dir| dir.parent() == Some(path))
                .filter_map(|dir| dir.file_name())
                .map(|name| name.to_string_lossy().into_owned())
                .collect()
        }
        fn env_dir(&self, key: &str) -> Option<PathBuf> {
            self.env.get(key).cloned()
        }
        fn path_dirs(&self) -> Vec<PathBuf> {
            self.path.clone()
        }
        fn windows_app_path(&self, exe: &str) -> Option<PathBuf> {
            self.app_paths.get(exe).cloned()
        }
    }

    fn ids(editors: &[DetectedEditor]) -> Vec<&'static str> {
        editors.iter().map(|editor| editor.spec.id).collect()
    }

    fn find<'a>(editors: &'a [DetectedEditor], id: &str) -> &'a DetectedEditor {
        editors
            .iter()
            .find(|editor| editor.spec.id == id)
            .unwrap_or_else(|| panic!("{id} not detected"))
    }

    fn os_args(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn spec_table_has_unique_ids_and_covers_required_editors() {
        let mut seen = BTreeSet::new();
        for spec in EDITOR_SPECS {
            assert!(seen.insert(spec.id), "duplicate editor id {}", spec.id);
            assert!(!spec.name.is_empty());
            assert!(!spec.commands.is_empty(), "{} is undetectable", spec.id);
        }
        for required in [
            "vscode",
            "vscode-insiders",
            "cursor",
            "windsurf",
            "zed",
            "sublime",
            "intellij-idea",
            "webstorm",
            "pycharm",
            "goland",
            "clion",
            "rustrover",
        ] {
            assert!(seen.contains(required), "missing {required}");
        }
    }

    #[test]
    fn nothing_installed_detects_nothing() {
        assert!(detect_editors(&FakeProbe::default()).is_empty());
    }

    #[test]
    fn windows_detects_install_dirs_app_paths_jetbrains_and_path() {
        let probe = FakeProbe::default()
            .env("LOCALAPPDATA", "C:/Users/u/AppData/Local")
            .env("ProgramFiles", "C:/Program Files")
            .path_dir("C:/bin")
            .file("C:/Users/u/AppData/Local/Programs/Microsoft VS Code/Code.exe")
            .app_path("sublime_text.exe", "D:/Apps/Sublime/sublime_text.exe")
            .file("D:/Apps/Sublime/sublime_text.exe")
            .dir("C:/Program Files/JetBrains")
            .dir("C:/Program Files/JetBrains/WebStorm 2023.3")
            .file("C:/Program Files/JetBrains/WebStorm 2023.3/bin/webstorm64.exe")
            .dir("C:/Program Files/JetBrains/WebStorm 2024.2")
            .file("C:/Program Files/JetBrains/WebStorm 2024.2/bin/webstorm64.exe")
            .file("C:/bin/cursor.cmd")
            .file("C:/Users/u/AppData/Local/JetBrains/Toolbox/scripts/clion.cmd");
        let editors = detect_editors(&probe);
        assert_eq!(
            ids(&editors),
            ["vscode", "cursor", "sublime", "webstorm", "clion"]
        );
        let path = |editor: &DetectedEditor| editor.install.clone();
        assert_eq!(
            path(find(&editors, "vscode")),
            PathBuf::from("C:/Users/u/AppData/Local/Programs/Microsoft VS Code/Code.exe")
        );
        assert_eq!(
            path(find(&editors, "webstorm")),
            PathBuf::from("C:/Program Files/JetBrains/WebStorm 2024.2/bin/webstorm64.exe")
        );
        assert_eq!(
            path(find(&editors, "sublime")),
            PathBuf::from("D:/Apps/Sublime/sublime_text.exe")
        );
        assert_eq!(
            path(find(&editors, "cursor")),
            PathBuf::from("C:/bin/cursor.cmd")
        );
        assert_eq!(
            path(find(&editors, "clion")),
            PathBuf::from("C:/Users/u/AppData/Local/JetBrains/Toolbox/scripts/clion.cmd")
        );
    }

    #[test]
    fn windows_ignores_stale_app_path_registrations() {
        let probe = FakeProbe::default().app_path("Code.exe", "C:/gone/Code.exe");
        assert!(detect_editors(&probe).is_empty());
    }

    fn exe_editor(id: &str, program: &str) -> DetectedEditor {
        DetectedEditor {
            spec: spec_by_id(id).unwrap(),
            install: PathBuf::from(program),
        }
    }

    fn at(line: u32, column: Option<u32>) -> EditorLocation {
        EditorLocation {
            line: Some(line),
            column,
        }
    }

    #[test]
    fn executable_line_arguments_follow_each_family() {
        let target = Path::new("/w/src/lib.rs");
        let cases: [(&str, &str, Vec<OsString>); 4] = [
            (
                "cursor",
                "/usr/bin/cursor",
                os_args(&["--goto", "/w/src/lib.rs:5:2"]),
            ),
            ("zed", "/usr/bin/zed", os_args(&["/w/src/lib.rs:5:2"])),
            ("sublime", "/usr/bin/subl", os_args(&["/w/src/lib.rs:5:2"])),
            (
                "rustrover",
                "/usr/bin/rustrover",
                os_args(&["--line", "5", "--column", "2", "/w/src/lib.rs"]),
            ),
        ];
        for (id, program, expected) in cases {
            let plan = build_launch_plan(&exe_editor(id, program), target, false, at(5, Some(2)));
            assert_eq!(plan.program, PathBuf::from(program), "{id}");
            assert_eq!(plan.args, expected, "{id}");
        }
    }

    #[test]
    fn folders_and_zero_lines_open_without_location() {
        let editor = exe_editor("vscode", "/usr/bin/code");
        let folder = build_launch_plan(&editor, Path::new("/w"), true, at(10, Some(1)));
        assert_eq!(folder.args, os_args(&["/w"]));
        let zero = build_launch_plan(&editor, Path::new("/w/a.ts"), false, at(0, Some(4)));
        assert_eq!(zero.args, os_args(&["/w/a.ts"]));
        let no_column = build_launch_plan(&editor, Path::new("/w/a.ts"), false, at(3, Some(0)));
        assert_eq!(no_column.args, os_args(&["--goto", "/w/a.ts:3"]));
    }

    #[test]
    fn hostile_file_names_stay_single_arguments() {
        let editor = exe_editor("sublime", "/usr/bin/subl");
        let target = Path::new("/w/$(touch pwned); rm -rf ~ `x`.txt");
        let plan = build_launch_plan(&editor, target, false, EditorLocation::default());
        assert_eq!(plan.args, vec![target.as_os_str().to_os_string()]);
    }

    #[test]
    fn open_path_rejects_unknown_editor_ids_before_touching_the_host() {
        let error = editor_open_path_sync("not-an-editor", "/nonexistent", "", Default::default())
            .expect_err("unknown editor");
        assert!(error.message.contains("Unknown editor"));
    }

    #[test]
    fn open_path_rejects_paths_escaping_the_workspace() {
        let dir = tempfile::tempdir().expect("tempdir");
        let error = editor_open_path_sync(
            "vscode",
            &dir.path().to_string_lossy(),
            "../outside.txt",
            Default::default(),
        )
        .expect_err("escaping path");
        assert!(matches!(
            error.code,
            crate::commands::fs::FsErrorCode::InvalidPath
        ));
    }
}
