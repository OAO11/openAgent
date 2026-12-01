use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::header::AUTHORIZATION;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::runtime::process::terminate_child_process_tree;
use crate::services::kbrain_health::parse_health;
use crate::services::system_proxy;

const TOKEN_ENV: &str = "K_BRAIN_BACKEND_TOKEN";
/// 应用代理取值（见 `system_proxy::kbrain_proxy_value`）；必须总是设置，
/// 否则 K-brain 会回退到继承的 HTTP(S)_PROXY。
const PROXY_ENV: &str = "LIVEAGENT_KBRAIN_PROXY";
const DEBUG_BINARY_ENV: &str = "LIVEAGENT_KBRAIN_BINARY";
const PROTOCOL_VERSION: &str = "kbrain.agent.v1";
const READY_PREFIX: &str = "k-brain backend listening on ";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_GRACE: Duration = Duration::from_secs(2);
const STARTS_SUSPENDED_ERROR: &str = "正在迁移数据目录，本地服务将在应用重启后恢复";
const MAX_STDOUT_LINE: usize = 16 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KBrainBackendConnection {
    pub base_url: String,
    pub token: String,
    pub protocol_version: String,
    pub storage_id: String,
}

struct BackendProcess {
    child: Child,
    // Keeping stdin open enables the backend's parent-stdio watchdog.
    stdin: Option<ChildStdin>,
}

impl Drop for BackendProcess {
    fn drop(&mut self) {
        drop(self.stdin.take());
        match self.child.try_wait() {
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => {
                let _ = terminate_child_process_tree(&mut self.child, STOP_GRACE);
            }
        }
    }
}

enum StartupEvent {
    Ready(String),
    Eof,
    Error(String),
}

pub struct KBrainBackendManager {
    process: Mutex<Option<BackendProcess>>,
    connection: KBrainBackendConnection,
}

pub struct KBrainBackendState {
    manager: Mutex<Option<Arc<KBrainBackendManager>>>,
    start_lock: Mutex<()>,
    shutdown_epoch: AtomicU64,
    exiting: AtomicBool,
    /// Set while the data root is being copied: a restart now would run K-brain on the
    /// old root and lose whatever it writes before the app restarts on the new one.
    starts_suspended: AtomicBool,
    /// Every listener/token change (start, restart on a new port, shutdown), so
    /// dependents such as the managed Gateway never keep a stale backend.
    connection_tx: tokio::sync::watch::Sender<Option<KBrainBackendConnection>>,
    /// The start launched from app setup, so K-brain boots while the webview loads; the
    /// first frontend connect takes its outcome instead of starting a second attempt.
    prestart: Mutex<Option<Arc<Prestart>>>,
}

/// Outcome of the start launched from app setup (see [`KBrainBackendState::prestart`]).
struct Prestart {
    /// Shutdown epoch when the start was launched: a later stop/restart makes its error stale.
    epoch: u64,
    result: Mutex<Option<Result<KBrainBackendConnection, String>>>,
    done: Condvar,
}

impl Prestart {
    fn finish(&self, result: Result<KBrainBackendConnection, String>) {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *guard = Some(result);
        self.done.notify_all();
    }

    fn wait(&self) -> Result<KBrainBackendConnection, String> {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(result) = guard.as_ref() {
                return result.clone();
            }
            guard = self
                .done
                .wait(guard)
                .unwrap_or_else(|error| error.into_inner());
        }
    }
}

impl Default for KBrainBackendState {
    fn default() -> Self {
        Self {
            manager: Mutex::new(None),
            start_lock: Mutex::new(()),
            shutdown_epoch: AtomicU64::new(0),
            exiting: AtomicBool::new(false),
            starts_suspended: AtomicBool::new(false),
            connection_tx: tokio::sync::watch::channel(None).0,
            prestart: Mutex::new(None),
        }
    }
}

// Storage identity follows the canonical data root, never the ephemeral listener or token.
fn backend_storage_id(root: &Path) -> Result<String, String> {
    let canonical = root
        .canonicalize()
        .map_err(|_| "Unable to identify K-brain data root".to_string())?;
    let digest = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("local-{hex}"))
}

impl KBrainBackendManager {
    #[cfg(test)]
    fn start_with_binary_and_timeout(
        binary: PathBuf,
        backend_dir: PathBuf,
        startup_timeout: Duration,
    ) -> Result<Arc<Self>, String> {
        Self::start(binary, backend_dir, None, startup_timeout, &|| false)
    }

    fn start(
        binary: PathBuf,
        backend_dir: PathBuf,
        legacy_desktop_dir: Option<PathBuf>,
        startup_timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Arc<Self>, String> {
        if cancelled() {
            return Err("K-brain backend startup cancelled".into());
        }
        std::fs::create_dir_all(&backend_dir)
            .map_err(|_| "Unable to create K-brain data root".to_string())?;
        let storage_id = backend_storage_id(&backend_dir)?;
        let token = uuid::Uuid::new_v4().to_string();

        let image_renderer = std::env::current_exe()
            .map_err(|_| "Unable to locate the openAgent image renderer".to_string())?;
        let mut command = Command::new(&binary);
        super::kbrain_temp::configure(&mut command, &backend_dir)
            .map_err(|e| format!("Unable to prepare K-brain temporary directory: {e}"))?;
        command
            .arg("backend")
            .arg("-listen")
            .arg("127.0.0.1:0")
            .arg("-data-dir")
            .arg(&backend_dir)
            .arg("-parent-stdio")
            .env(TOKEN_ENV, &token)
            .env("LIVEAGENT_HOME", &backend_dir)
            .env(
                "OPENAGENT_DATA_DIR",
                crate::runtime::data_home::data_root().unwrap_or_else(|| backend_dir.clone()),
            )
            .env("OPENAGENT_BUILTIN_PROMPTS", "1")
            .env("OPENAGENT_IMAGE_RENDERER_EXE", image_renderer)
            // K-brain cannot discover the IANA system zone on Windows.
            .env(
                "TZ",
                crate::commands::config_commands::settings::os_time_zone(),
            )
            .env(PROXY_ENV, system_proxy::kbrain_proxy_value())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(legacy) = legacy_desktop_dir {
            command.arg("-legacy-desktop-dir").arg(legacy);
        }
        crate::runtime::process::configure_child_process_group(&mut command);

        let mut child = command
            .spawn()
            .map_err(|error| format!("failed to start K-brain backend: {error}"))?;
        let stdin = child.stdin.take();
        let mut process = BackendProcess { child, stdin };
        let stdout = match process.child.stdout.take() {
            Some(stdout) => stdout,
            None => {
                return Err("K-brain backend stdout was not piped".to_string());
            }
        };
        if let Some(stderr) = process.child.stderr.take() {
            spawn_stderr_drain(stderr, token.clone())?;
        }
        // Only READY and the terminal stream event enter this bounded channel.
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(2);
        thread::Builder::new()
            .name("kbrain-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    match read_bounded_line(&mut reader, MAX_STDOUT_LINE) {
                        Ok(Some(line)) => {
                            if let Some(url) = parse_ready_url(&line) {
                                let _ = ready_tx.send(StartupEvent::Ready(url));
                                match io::copy(&mut reader, &mut io::sink()) {
                                    Ok(_) => {
                                        let _ = ready_tx.send(StartupEvent::Eof);
                                    }
                                    Err(error) => {
                                        let _ =
                                            ready_tx.send(StartupEvent::Error(error.to_string()));
                                    }
                                }
                                return;
                            }
                        }
                        Ok(None) => {
                            let _ = ready_tx.send(StartupEvent::Eof);
                            return;
                        }
                        Err(error) => {
                            let _ = ready_tx.send(StartupEvent::Error(error.to_string()));
                            return;
                        }
                    }
                }
            })
            .map_err(|error| format!("failed to start K-brain stdout reader: {error}"))?;

        let deadline = Instant::now() + startup_timeout;
        let base_url = loop {
            if cancelled() {
                return Err("K-brain backend startup cancelled".into());
            }
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(100));
            match ready_rx.recv_timeout(wait) {
                Ok(StartupEvent::Ready(url)) => break url,
                Ok(StartupEvent::Eof) => {
                    let status = child_status_after_eof(&mut process.child)?;
                    return Err(match status {
                        Some(status) => format!(
                            "K-brain backend exited before becoming ready (code {})",
                            status.code().unwrap_or(-1)
                        ),
                        None => "K-brain backend stdout closed before becoming ready".to_string(),
                    });
                }
                Ok(StartupEvent::Error(error)) => {
                    return Err(format!(
                        "failed to read K-brain backend startup output: {error}"
                    ));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("K-brain backend startup output reader disconnected".to_string());
                }
            }
            if let Some(status) = process
                .child
                .try_wait()
                .map_err(|error| format!("failed to inspect K-brain backend: {error}"))?
            {
                return Err(format!(
                    "K-brain backend exited before becoming ready (code {})",
                    status.code().unwrap_or(-1)
                ));
            }
            if Instant::now() >= deadline {
                return Err(
                    "K-brain backend did not become ready before the startup timeout".into(),
                );
            }
        };

        let connection = KBrainBackendConnection {
            base_url,
            token,
            protocol_version: PROTOCOL_VERSION.to_string(),
            storage_id,
        };
        wait_for_health(
            &connection,
            deadline,
            &mut process.child,
            &ready_rx,
            cancelled,
        )?;

        Ok(Arc::new(Self {
            process: Mutex::new(Some(process)),
            connection,
        }))
    }

    pub fn connection(&self) -> KBrainBackendConnection {
        self.connection.clone()
    }

    pub fn is_running(&self) -> bool {
        let Ok(mut guard) = self.process.lock() else {
            return false;
        };
        let Some(process) = guard.as_mut() else {
            return false;
        };
        match process.child.try_wait() {
            Ok(None) => true,
            Ok(Some(_)) | Err(_) => {
                guard.take();
                false
            }
        }
    }

    pub fn shutdown(&self) {
        // Release the process mutex before waiting for the child tree.
        let process = self.process.lock().ok().and_then(|mut guard| guard.take());
        if let Some(process) = process {
            drop(process);
        }
    }
}

impl KBrainBackendState {
    pub fn ensure_started(&self, _app: &AppHandle) -> Result<KBrainBackendConnection, String> {
        let binary = resolve_binary()?;
        let root = crate::runtime::data_home::data_root().ok_or_else(|| {
            "failed to resolve openAgent data directory; check OPENAGENT_HOME".to_string()
        })?;
        // K-brain receives this exact root through -data-dir and its existing
        // LIVEAGENT_HOME contract. A new product never imports legacy user data.
        self.ensure_started_with_paths(binary, root, None)
    }

    #[cfg(test)]
    fn ensure_started_with_binary(
        &self,
        binary: PathBuf,
        app_data_dir: PathBuf,
    ) -> Result<KBrainBackendConnection, String> {
        self.ensure_started_with_paths(binary, app_data_dir, None)
    }

    fn ensure_started_with_paths(
        &self,
        binary: PathBuf,
        app_data_dir: PathBuf,
        legacy_desktop_dir: Option<PathBuf>,
    ) -> Result<KBrainBackendConnection, String> {
        let epoch = self.shutdown_epoch.load(Ordering::SeqCst);
        let cancelled = || {
            self.exiting.load(Ordering::SeqCst)
                || self.shutdown_epoch.load(Ordering::SeqCst) != epoch
        };
        let _start_guard = self
            .start_lock
            .lock()
            .map_err(|_| "K-brain backend start lock is poisoned".to_string())?;

        if self.starts_suspended.load(Ordering::SeqCst) {
            return Err(STARTS_SUSPENDED_ERROR.into());
        }
        if cancelled() {
            return Err("K-brain backend startup cancelled".into());
        }
        let existing = {
            let guard = self
                .manager
                .lock()
                .map_err(|_| "K-brain backend state is poisoned".to_string())?;
            guard.as_ref().cloned()
        };
        if let Some(manager) = existing {
            if manager.is_running() {
                return Ok(manager.connection());
            }
            // The snapshot above deliberately drops the state mutex before
            // probing/removing a dead process; do not nest manager locks.
            let stale = self
                .manager
                .lock()
                .map_err(|_| "K-brain backend state is poisoned".to_string())?
                .take();
            if let Some(stale) = stale {
                stale.shutdown();
                self.connection_tx.send_replace(None);
            }
        }

        // Convert startup panics before unwinding through the serialization lock.
        let manager = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            KBrainBackendManager::start(
                binary,
                app_data_dir,
                legacy_desktop_dir,
                STARTUP_TIMEOUT,
                &cancelled,
            )
        }))
        .map_err(|_| "K-brain backend startup panicked".to_string())??;
        if cancelled() {
            return Err("K-brain backend startup cancelled".into());
        }
        let connection = manager.connection();
        self.manager
            .lock()
            .map_err(|_| "K-brain backend state is poisoned".to_string())?
            .replace(manager);
        self.connection_tx.send_replace(Some(connection.clone()));
        Ok(connection)
    }

    /// Starts K-brain on a background thread during app setup, so the process boots while the
    /// webview is still loading the frontend instead of after it asks for the connection.
    pub fn prestart(self: &Arc<Self>, app: &AppHandle) {
        let handle = app.clone();
        self.prestart_with(move |state| state.ensure_started(&handle));
    }

    fn prestart_with<F>(self: &Arc<Self>, start: F)
    where
        F: FnOnce(&Self) -> Result<KBrainBackendConnection, String> + Send + 'static,
    {
        let slot = Arc::new(Prestart {
            epoch: self.shutdown_epoch.load(Ordering::SeqCst),
            result: Mutex::new(None),
            done: Condvar::new(),
        });
        let Ok(mut pending) = self.prestart.lock() else {
            return;
        };
        *pending = Some(Arc::clone(&slot));
        drop(pending);
        let state = Arc::clone(self);
        let spawned = thread::Builder::new()
            .name("kbrain-prestart".into())
            .spawn(move || {
                let started = Instant::now();
                let result =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| start(&state)))
                        .unwrap_or_else(|_| Err("K-brain backend startup panicked".into()));
                let elapsed = started.elapsed().as_millis();
                let at = crate::runtime::startup_timing::since_launch_ms();
                match &result {
                    Ok(_) => eprintln!(
                        "[startup] K-brain backend ready at {at} ms (start took {elapsed} ms)"
                    ),
                    Err(error) => eprintln!(
                        "[startup] K-brain backend start failed at {at} ms after {elapsed} ms: {error}"
                    ),
                }
                slot.finish(result);
            });
        if let Err(error) = spawned {
            eprintln!("failed to start K-brain early: {error}");
            // Nothing will fill the slot: the frontend starts the backend on demand instead.
            if let Ok(mut pending) = self.prestart.lock() {
                pending.take();
            }
        }
    }

    /// The connection for the frontend's bootstrap. The first call waits for the setup start
    /// and reports its failure as its own (one start attempt, one startup timeout, exactly as
    /// when the frontend launched it); afterwards, or once a stop/restart superseded that
    /// start, it is a plain [`Self::ensure_started`].
    pub fn connection_for_frontend(
        &self,
        app: &AppHandle,
    ) -> Result<KBrainBackendConnection, String> {
        self.connection_for_frontend_with(|state| state.ensure_started(app))
    }

    fn connection_for_frontend_with(
        &self,
        start: impl FnOnce(&Self) -> Result<KBrainBackendConnection, String>,
    ) -> Result<KBrainBackendConnection, String> {
        let prestart = self
            .prestart
            .lock()
            .ok()
            .and_then(|mut pending| pending.take());
        if let Some(prestart) = prestart {
            if let Err(error) = prestart.wait() {
                if prestart.epoch == self.shutdown_epoch.load(Ordering::SeqCst) {
                    return Err(error);
                }
            }
        }
        // A running backend is reused; a dead or stopped one is started again.
        start(self)
    }

    /// The live backend, without starting one: callers that merely follow
    /// K-Brain (the managed Gateway) must never launch it, e.g. during an update.
    pub fn running_connection(&self) -> Option<KBrainBackendConnection> {
        let manager = self.manager.lock().ok()?.as_ref().cloned()?;
        manager.is_running().then(|| manager.connection())
    }

    pub fn subscribe_connection(
        &self,
    ) -> tokio::sync::watch::Receiver<Option<KBrainBackendConnection>> {
        self.connection_tx.subscribe()
    }

    pub fn shutdown(&self) {
        // Wake the startup/health loops before waiting for serialization.
        self.shutdown_epoch.fetch_add(1, Ordering::SeqCst);
        let Ok(_start_guard) = self.start_lock.lock() else {
            return;
        };
        let manager = self.manager.lock().ok().and_then(|mut guard| guard.take());
        if let Some(manager) = manager {
            manager.shutdown();
            self.connection_tx.send_replace(None);
        }
    }

    /// Stops K-brain and refuses to start it again until [`Self::resume_starts`].
    pub fn suspend_and_shutdown(&self) {
        self.starts_suspended.store(true, Ordering::SeqCst);
        self.shutdown();
    }

    pub fn resume_starts(&self) {
        self.starts_suspended.store(false, Ordering::SeqCst);
    }

    /// Replaces a backend that stopped answering (startup or settings never finish) with a
    /// fresh process; the next request reconnects to it.
    pub fn restart(&self, app: &AppHandle) -> Result<KBrainBackendConnection, String> {
        self.shutdown();
        self.ensure_started(app)
    }

    pub fn shutdown_for_exit(&self) {
        self.exiting.store(true, Ordering::SeqCst);
        self.shutdown();
    }

    /// 把当前应用代理推给运行中的 K-brain（best effort）。持有 start_lock，
    /// 避免与并发启动竞争：启动中的进程要么已用新值 spawn，要么在此之后收到推送。
    /// 未运行时无需推送，下次 spawn 会经 env 读取最新值。
    pub fn push_proxy_setting(&self) {
        let Ok(_start_guard) = self.start_lock.lock() else {
            return;
        };
        let manager = self
            .manager
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        let Some(manager) = manager.filter(|manager| manager.is_running()) else {
            return;
        };
        let proxy = system_proxy::kbrain_proxy_value();
        if let Err(error) = put_proxy_setting(&manager.connection(), &proxy) {
            eprintln!("failed to push proxy setting to K-brain backend: {error}");
        }
    }
}

fn put_proxy_setting(connection: &KBrainBackendConnection, proxy: &str) -> Result<(), String> {
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|error| format!("failed to create K-brain client: {error}"))?;
    // 错误信息只带状态码，不带代理 URL/凭据。
    client
        .put(format!("{}/v1/network/proxy", connection.base_url))
        .header(AUTHORIZATION, format!("Bearer {}", connection.token))
        .json(&serde_json::json!({ "proxy": proxy }))
        .send()
        .map_err(|error| format!("request failed: {}", error.without_url()))?
        .error_for_status()
        .map(|_| ())
        .map_err(|error| format!("unexpected status {:?}", error.status()))
}

impl Drop for KBrainBackendManager {
    fn drop(&mut self) {
        if let Ok(process) = self.process.get_mut() {
            if let Some(process) = process.take() {
                drop(process);
            }
        }
    }
}

/// Restarts the bundled K-brain: the escape from a startup screen waiting on a stuck backend.
#[tauri::command]
pub async fn kbrain_backend_restart(
    app: AppHandle,
    state: State<'_, Arc<KBrainBackendState>>,
) -> Result<KBrainBackendConnection, String> {
    let state = Arc::clone(state.inner());
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || state.restart(&handle))
        .await
        .map_err(|error| format!("K-brain backend restart task failed: {error}"))?
}

#[tauri::command]
pub async fn kbrain_backend_connection(
    app: AppHandle,
    state: State<'_, Arc<KBrainBackendState>>,
) -> Result<KBrainBackendConnection, String> {
    static FIRST_REQUEST: AtomicBool = AtomicBool::new(false);
    crate::runtime::startup_timing::log_once(&FIRST_REQUEST, "frontend asked for K-brain");
    let state = Arc::clone(state.inner());
    let handle = app.clone();
    let connection =
        tauri::async_runtime::spawn_blocking(move || state.connection_for_frontend(&handle))
            .await
            .map_err(|error| format!("K-brain backend startup task failed: {error}"))??;
    Ok(connection)
}

fn resolve_binary() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var(DEBUG_BINARY_ENV) {
        let path = PathBuf::from(value.trim());
        if !path.is_absolute() {
            return Err(format!("{DEBUG_BINARY_ENV} must be an absolute path"));
        }
        return Ok(path);
    }

    let executable = std::env::current_exe()
        .map_err(|error| format!("failed to locate LiveAgent executable: {error}"))?;
    let directory = executable
        .parent()
        .ok_or_else(|| "LiveAgent executable has no parent directory".to_string())?;
    let name = { "k-brain.exe" };
    Ok(directory.join(name))
}

fn child_status_after_eof(child: &mut Child) -> Result<Option<std::process::ExitStatus>, String> {
    let deadline = Instant::now() + Duration::from_millis(100);
    loop {
        if let Some(status) = child.try_wait().map_err(|error| {
            format!("failed to inspect K-brain backend after stdout EOF: {error}")
        })? {
            return Ok(Some(status));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn check_startup_process(
    child: &mut Child,
    events: &std::sync::mpsc::Receiver<StartupEvent>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    if cancelled() {
        return Err("K-brain backend startup cancelled".into());
    }
    if let Some(status) = child
        .try_wait()
        .map_err(|error| format!("failed to inspect K-brain backend: {error}"))?
    {
        return Err(format!(
            "K-brain backend exited during health check ({status})"
        ));
    }
    match events.try_recv() {
        Ok(StartupEvent::Eof) => Err("K-brain backend stdout closed during health check".into()),
        Ok(StartupEvent::Error(error)) => {
            Err(format!("failed to read K-brain backend output: {error}"))
        }
        Err(std::sync::mpsc::TryRecvError::Disconnected) => {
            Err("K-brain backend output reader disconnected during health check".into())
        }
        Ok(StartupEvent::Ready(_)) | Err(std::sync::mpsc::TryRecvError::Empty) => Ok(()),
    }
}

fn wait_for_health(
    connection: &KBrainBackendConnection,
    deadline: Instant,
    child: &mut Child,
    events: &std::sync::mpsc::Receiver<StartupEvent>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .map_err(|error| format!("failed to create K-brain health client: {error}"))?;
    let url = format!("{}/v1/health", connection.base_url);
    loop {
        check_startup_process(child, events, cancelled)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("K-brain backend health check timed out".into());
        }
        let result = client
            .get(&url)
            .timeout(remaining.min(Duration::from_millis(500)))
            .header(AUTHORIZATION, format!("Bearer {}", connection.token))
            .send()
            .and_then(|response| response.error_for_status())
            .and_then(|response| response.json::<serde_json::Value>());
        check_startup_process(child, events, cancelled)?;
        if Instant::now() >= deadline {
            return Err("K-brain backend health check timed out".into());
        }
        // 传输或 JSON 错误继续等待；拿到 JSON 后按契约判定，矛盾或类型错误立即失败。
        if let Ok(body) = result {
            return parse_health(&body).map(|_| ());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(remaining.min(Duration::from_millis(100)));
    }
}

fn spawn_stderr_drain(stderr: impl Read + Send + 'static, token: String) -> Result<(), String> {
    thread::Builder::new()
        .name("kbrain-stderr".into())
        .spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buffer = [0u8; 4096];
            // The newest output stays in a bounded in-memory tail for the
            // diagnostics export; the token is redacted when the tail is read.
            crate::commands::diagnostics::reset_kbrain_stderr_tail(&token);
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(bytes) => {
                        crate::commands::diagnostics::append_kbrain_stderr(&buffer[..bytes])
                    }
                }
            }
        })
        .map_err(|error| format!("failed to start K-brain stderr reader: {error}"))?;
    Ok(())
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    let mut line = Vec::new();
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Ok(Some(String::from_utf8_lossy(&line).into_owned()))
            };
        }
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let consume = newline.map(|index| index + 1).unwrap_or(buffer.len());
        let remaining = max_bytes.saturating_sub(line.len());
        if consume > remaining {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "K-brain stdout line exceeds limit",
            ));
        }
        line.extend_from_slice(&buffer[..consume]);
        reader.consume(consume);
        if newline.is_some() {
            return Ok(Some(String::from_utf8_lossy(&line).into_owned()));
        }
    }
}

fn parse_ready_url(line: &str) -> Option<String> {
    let candidate = line.trim().strip_prefix(READY_PREFIX)?.trim();
    let url = tauri::Url::parse(candidate).ok()?;
    if url.scheme() != "http"
        || url.host_str()? != "127.0.0.1"
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return None;
    }
    let port = url.port()?;
    if port == 0 {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    static CHILD_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 单请求 HTTP 桩：返回给定状态码，并把收到的原始请求交回。
    fn proxy_endpoint_stub(status: &'static str) -> (String, thread::JoinHandle<String>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let base_url = format!("http://{}", listener.local_addr().expect("stub addr"));
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let read = stream.read(&mut chunk).expect("read request");
                request.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&request);
                if read == 0
                    || text
                        .split_once("\r\n\r\n")
                        .is_some_and(|(_, b)| b.ends_with('}'))
                {
                    break;
                }
            }
            let response =
                format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            String::from_utf8_lossy(&request).into_owned()
        });
        (base_url, handle)
    }

    #[test]
    fn storage_identity_is_stable_and_data_root_scoped() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let id = backend_storage_id(root.path()).unwrap();
        assert_eq!(id, backend_storage_id(&root.path().join(".")).unwrap());
        assert_ne!(id, backend_storage_id(other.path()).unwrap());
        assert!(!id.contains(root.path().to_string_lossy().as_ref()));
    }

    #[test]
    fn put_proxy_setting_sends_authorized_json_and_hides_value_on_failure() {
        let proxy = "socks5h://user:secret@proxy.local:1080";
        let connection = |base_url: String| KBrainBackendConnection {
            base_url,
            token: "test-token".into(),
            protocol_version: PROTOCOL_VERSION.into(),
            storage_id: "test-storage".into(),
        };

        let (base_url, handle) = proxy_endpoint_stub("200 OK");
        put_proxy_setting(&connection(base_url), proxy).expect("push accepted");
        let request = handle.join().expect("stub thread");
        assert!(request.starts_with("PUT /v1/network/proxy HTTP/1.1\r\n"));
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer test-token\r\n"));
        assert!(request.ends_with(r#"{"proxy":"socks5h://user:secret@proxy.local:1080"}"#));

        let (base_url, handle) = proxy_endpoint_stub("400 Bad Request");
        let error = put_proxy_setting(&connection(base_url), proxy).expect_err("push rejected");
        handle.join().expect("stub thread");
        assert!(error.contains("400"), "{error}");
        assert!(!error.contains("secret") && !error.contains("proxy.local"));
    }

    #[test]
    fn push_proxy_setting_is_a_noop_without_a_running_backend() {
        KBrainBackendState::default().push_proxy_setting();
    }

    #[test]
    fn parses_only_strict_loopback_ready_urls() {
        assert_eq!(
            parse_ready_url("k-brain backend listening on http://127.0.0.1:41234"),
            Some("http://127.0.0.1:41234".to_string())
        );
        for line in [
            "ready http://127.0.0.1:41234",
            "k-brain backend listening on http://localhost:41234",
            "k-brain backend listening on http://127.0.0.1:41234/path",
            "k-brain backend listening on http://user:pass@127.0.0.1:41234/",
            "k-brain backend listening on http://127.0.0.1:41234/?x=1",
            "k-brain backend listening on http://192.168.1.2:41234/",
        ] {
            assert_eq!(
                parse_ready_url(line),
                None,
                "accepted invalid ready line: {line}"
            );
        }
    }

    fn fake_connection(port: u16) -> KBrainBackendConnection {
        KBrainBackendConnection {
            base_url: format!("http://127.0.0.1:{port}"),
            token: "token".into(),
            protocol_version: PROTOCOL_VERSION.into(),
            storage_id: "local-test".into(),
        }
    }

    #[test]
    fn frontend_connect_waits_for_the_setup_start_and_hands_over_its_failure_once() {
        let state = Arc::new(KBrainBackendState::default());
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        state.prestart_with(move |_| {
            release_rx.recv().expect("release");
            Err("K-brain backend exited before becoming ready (code 23)".into())
        });
        let starts = AtomicU64::new(0);
        let waiter = {
            let state = Arc::clone(&state);
            thread::spawn(move || {
                state.connection_for_frontend_with(|_| Err("second start must not run".into()))
            })
        };
        thread::sleep(Duration::from_millis(50));
        assert!(
            !waiter.is_finished(),
            "the connect must wait for the setup start"
        );
        release_tx.send(()).expect("release");
        let error = waiter.join().expect("waiter").expect_err("setup failure");
        assert!(error.contains("code 23"), "{error}");
        // The failure was reported once; the retry the frontend makes starts the backend again.
        let retried = state
            .connection_for_frontend_with(|_| {
                starts.fetch_add(1, Ordering::SeqCst);
                Ok(fake_connection(1))
            })
            .expect("retry starts");
        assert_eq!(retried.base_url, "http://127.0.0.1:1");
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_setup_start_failure_superseded_by_a_restart_is_not_reported() {
        let state = Arc::new(KBrainBackendState::default());
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        state.prestart_with(move |_| {
            let _ = done_tx.send(());
            Err("K-brain backend startup cancelled".into())
        });
        done_rx.recv().expect("setup start ran");
        // A stop/restart after the setup start made its outcome stale.
        state.shutdown();
        let connection = state
            .connection_for_frontend_with(|_| Ok(fake_connection(2)))
            .expect("fresh start");
        assert_eq!(connection.base_url, "http://127.0.0.1:2");
    }

    #[test]
    fn without_a_setup_start_the_frontend_connect_starts_on_demand() {
        let state = KBrainBackendState::default();
        let connection = state
            .connection_for_frontend_with(|_| Ok(fake_connection(3)))
            .expect("start");
        assert_eq!(connection.base_url, "http://127.0.0.1:3");
    }

    #[test]
    fn running_connection_without_a_backend_is_none_and_never_starts_one() {
        let state = KBrainBackendState::default();
        assert!(state.running_connection().is_none());
        assert!(
            state.manager.lock().unwrap().is_none(),
            "reading must not launch K-Brain"
        );
        assert!(state.subscribe_connection().borrow().is_none());
    }
}
