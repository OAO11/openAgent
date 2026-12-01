use std::io;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

#[path = "process_identity.rs"]
mod identity;
pub use identity::ProcessIdentity;
pub(crate) use identity::{
    child_process_identity, match_identity, probe_process_identity,
    terminate_process_tree_with_identity, IdentityMatch, IdentityProbe, TreeTermination,
};

pub(crate) fn configure_child_process_group(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x08000000;
    command.creation_flags(CREATE_NO_WINDOW);
}

pub(crate) fn signal_process_tree_by_pid(pid: u32, _force: bool) {
    let mut command = Command::new("taskkill");
    configure_child_process_group(&mut command);
    let _ = command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub(crate) fn signal_child_process_tree(child: &Child, force: bool) {
    {
        let _ = force;
        if let Err(error) = identity::signal_child_tree(child) {
            eprintln!("Failed to signal verified child tree: {error}");
        }
    }
}

pub(crate) fn terminate_child_process_tree(
    child: &mut Child,
    grace: Duration,
) -> io::Result<ExitStatus> {
    signal_child_process_tree(child, false);
    let grace_started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if grace_started.elapsed() >= grace {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    signal_child_process_tree(child, true);
    let _ = child.kill();
    child.wait()
}

pub(crate) fn kill_child_process_tree_best_effort(child: &mut Child) {
    signal_child_process_tree(child, true);
    let _ = child.kill();
    let _ = child.wait();
}

/// Terminates a process tree identified only by its group-leader pid (no
/// Child handle): TERM to the group, bounded grace while probing the leader,
/// then an unconditional KILL sweep so group members that outlived the
/// leader are still reaped.
pub(crate) fn terminate_process_tree_by_pid(pid: u32, grace: Duration) {
    signal_process_tree_by_pid(pid, false);
    let grace_started = Instant::now();
    while matches!(probe_process_start_time(pid), ProcessProbe::Alive { .. }) {
        if grace_started.elapsed() >= grace {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    signal_process_tree_by_pid(pid, true);
}

/// Liveness probe outcome. `Unknown` (transient probe failure) is distinct
/// from `Dead` so callers never mistake a hiccup for an exit and, worse,
/// kill or forget a live process based on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProcessProbe {
    Alive { started_at_ms: i64 },
    Dead,
    Unknown,
}

pub(crate) fn process_start_time_ms(pid: u32) -> Option<i64> {
    match probe_process_start_time(pid) {
        ProcessProbe::Alive { started_at_ms } => Some(started_at_ms),
        ProcessProbe::Dead | ProcessProbe::Unknown => None,
    }
}

pub(crate) fn probe_process_start_time(pid: u32) -> ProcessProbe {
    match probe_process_identity(pid) {
        IdentityProbe::Alive(ProcessIdentity::Windows {
            creation_time_100ns,
        }) => {
            const EPOCH_OFFSET: u64 = 116_444_736_000_000_000;
            match creation_time_100ns.checked_sub(EPOCH_OFFSET) {
                Some(ticks) => ProcessProbe::Alive {
                    started_at_ms: (ticks / 10_000) as i64,
                },
                None => ProcessProbe::Unknown,
            }
        }
        IdentityProbe::Dead => ProcessProbe::Dead,
        _ => ProcessProbe::Unknown,
    }
}

/// 启动时间比对的容差：超出即认为这个 pid 已被别的进程复用，不能再对它发信号。
///
/// unix 侧 `ps -o etime=` 只有秒级精度，换算出来的启动时间必然有抖动，所以这里必须
/// 留出宽容度；windows 侧 `GetProcessTimes` 直接给出创建时间，精确到 100ns，同样的
/// 宽容度只是稍宽一点，不会漏判 pid 复用。**这个常量必须在所有平台都可见**——它被
/// 非 `cfg` 门控的 `terminate_process_tree_by_pid_if_same` 使用，只在 unix 下定义会让
/// Windows 构建会直接报 E0425。
const PID_START_TIME_TOLERANCE_MS: i64 = 2_000;

/// 按 pid 终止进程树，但先确认这个 pid 仍是当初启动的那个进程。
///
/// 收尸线程会在子进程退出后立刻 `wait()` 掉它，此后 pid 可以被内核复用——
/// 对一个"已经不是我们子进程"的 pid 发 TERM/KILL 会误伤无辜。所以调用方在启动时
/// 记下 `started_at_ms`，这里先比对启动时间：进程已消失（被判 Dead）或启动时间
/// 对不上（pid 复用）时直接返回。
pub(crate) fn terminate_process_tree_by_pid_if_same(
    pid: u32,
    started_at_ms: Option<i64>,
    grace: Duration,
) {
    let Some(expected_started_at_ms) = started_at_ms else {
        // 启动时没探测到启动时间（`ps` 失败等）：退回旧的 pid-only 语义，
        // 与 managed_process 的既有取舍一致。
        terminate_process_tree_by_pid(pid, grace);
        return;
    };
    match probe_process_start_time(pid) {
        ProcessProbe::Dead => return,
        ProcessProbe::Alive {
            started_at_ms: actual,
        } if (actual - expected_started_at_ms).abs() > PID_START_TIME_TOLERANCE_MS => return,
        // Unknown（探测失败）沿用旧行为：保守发信号，宁可多杀一次进程组。
        ProcessProbe::Alive { .. } | ProcessProbe::Unknown => {}
    }
    terminate_process_tree_by_pid(pid, grace);
}

/// Spawn a fire-and-forget child and reap it on a detached thread.
///
/// `std::process::Child` 不实现 drop-reap：`spawn()` 之后把 Child 丢掉，子进程退出
/// 时没有人 `wait()`，它就会在本进程下挂成 `<defunct>`，直到本进程退出为止。
/// 系统启动器（`open` / `explorer.exe` / `xdg-open`）必须"不等它、但要收尸"——
/// 否则每次在 Finder/资源管理器中显示文件都漏一个僵尸，长会话里 PID 表持续增长。
///
/// 返回子进程 pid，供调用方记录与测试观察。
pub(crate) fn spawn_and_reap(command: &mut Command) -> io::Result<u32> {
    let child = command.spawn()?;
    let pid = child.id();
    spawn_child_reaper(child);
    Ok(pid)
}

/// 在分离线程里 `wait()` 掉一个不再需要句柄的子进程。
///
/// 线程创建失败（极端资源耗尽）时这个子进程会退化成未收尸——比在这里 panic
/// 或阻塞调用方都更可接受，且这是可观测的：它会在进程表里显示为 `<defunct>`。
pub(crate) fn spawn_child_reaper(mut child: Child) {
    let spawned = std::thread::Builder::new()
        .name("child-reaper".to_string())
        .spawn(move || {
            let _ = child.wait();
        });
    if let Err(error) = spawned {
        eprintln!("spawn child reaper failed (child may stay defunct): {error}");
    }
}
