use super::*;

fn cached_restored_registry(isolated: bool) -> ManagedProcessRegistry {
    let registry = ManagedProcessRegistry::with_journal_conn(Connection::open_in_memory().unwrap());
    let entry = ManagedProcessEntry {
        id: "historical-test".into(),
        label: None,
        command: "fake process only".into(),
        cwd: PathBuf::new(),
        shell: "test".into(),
        pid: 12_345_678,
        log_path: PathBuf::new(),
        started_at: 1_000,
        identity: Some(ProcessIdentity::Windows {
            creation_time_100ns: 100_000,
        }),
        finished_at: None,
        exit_code: None,
        isolated,
        restored: true,
        // Any accidental reliance on the display cache skips the probe.
        last_probe_at: u128::MAX,
        child: None,
    };
    registry.with_journal(|conn| {
        journal::insert_row(
            conn,
            &to_record(&entry),
            registry.owner_pid,
            registry.owner_started_at,
        )
        .unwrap()
    });
    registry
        .processes
        .lock()
        .unwrap()
        .insert(entry.id.clone(), entry);
    registry
}

#[test]
fn restored_stop_bypasses_cache_and_retires_gone_or_reused_without_signal() {
    use crate::runtime::process::IdentityProbe;
    for fresh in [
        IdentityProbe::Dead,
        IdentityProbe::Alive(ProcessIdentity::Windows {
            creation_time_100ns: 100_001,
        }),
    ] {
        let registry = cached_restored_registry(true);
        let mut probed = false;
        let response = registry
            .stop_with("historical-test".into(), |pid, expected, _| {
                probed = true;
                assert_eq!(pid, 12_345_678);
                // Fake OS probe, real identity decision; no process is killed.
                assert_eq!(match_identity(expected, fresh), IdentityMatch::Gone);
                Ok(TreeTermination::Gone)
            })
            .unwrap();
        assert!(probed);
        assert!(!response.stopped);
        assert!(!response.process.unwrap().running);
        assert_eq!(registry.revision.load(Ordering::SeqCst), 1);
        registry.with_journal(|conn| assert!(journal::read_rows(conn).unwrap().is_empty()));
    }
}

#[test]
fn restored_stop_unknown_keeps_running_and_journal_for_retry() {
    let registry = cached_restored_registry(true);
    let result = registry.stop_with("historical-test".into(), |_, expected, _| {
        assert_eq!(
            match_identity(expected, crate::runtime::process::IdentityProbe::Unknown),
            IdentityMatch::Unknown
        );
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "unknown identity",
        ))
    });
    assert!(result.is_err());
    assert!(registry.processes.lock().unwrap()["historical-test"]
        .finished_at
        .is_none());
    assert_eq!(registry.revision.load(Ordering::SeqCst), 0);
    registry.with_journal(|conn| assert_eq!(journal::read_rows(conn).unwrap().len(), 1));
}

#[test]
fn restored_stop_matching_identity_finishes_once() {
    let registry = cached_restored_registry(true);
    let response = registry
        .stop_with("historical-test".into(), |_, expected, _| {
            assert!(expected.is_some());
            Ok(TreeTermination::Terminated)
        })
        .unwrap();
    assert!(response.stopped);
    assert!(!response.process.unwrap().running);
    let again = registry
        .stop_with("historical-test".into(), |_, _, _| {
            panic!("already finished")
        })
        .unwrap();
    assert!(!again.stopped);
}

#[test]
fn restored_shutdown_unknown_is_not_forgotten_or_pid_swept() {
    let registry = cached_restored_registry(false);
    let mut checked = false;
    registry.shutdown_cleanup_with(|pid, identity, _| {
        assert_eq!(pid, 12_345_678);
        assert!(identity.is_some());
        checked = true;
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "unknown",
        ))
    });
    assert!(checked);
    assert!(registry.processes.lock().unwrap()["historical-test"]
        .finished_at
        .is_none());
    registry.with_journal(|conn| assert_eq!(journal::read_rows(conn).unwrap().len(), 1));
    registry.shutdown_cleanup_with(|_, _, _| Ok(TreeTermination::Gone));
    assert!(registry.processes.lock().unwrap()["historical-test"]
        .finished_at
        .is_some());
    registry.with_journal(|conn| assert!(journal::read_rows(conn).unwrap().is_empty()));
}

#[test]
fn startup_reconcile_revalidates_before_reaping_and_keeps_unknown_rows() {
    let registry = cached_restored_registry(false);
    registry.processes.lock().unwrap().clear();
    let mut checked = false;
    registry
        .startup_reconcile_with(
            |_, _, _| RecordProbe::AliveMatching,
            |pid, identity, _| {
                assert_eq!(pid, 12_345_678);
                assert!(identity.is_some());
                checked = true;
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "unknown fresh identity",
                ))
            },
        )
        .unwrap();
    assert!(checked);
    registry.with_journal(|conn| assert_eq!(journal::read_rows(conn).unwrap().len(), 1));
    registry
        .startup_reconcile_with(
            |_, _, _| RecordProbe::AliveMatching,
            |_, _, _| Ok(TreeTermination::Gone),
        )
        .unwrap();
    registry.with_journal(|conn| assert!(journal::read_rows(conn).unwrap().is_empty()));
}

#[test]
fn legacy_journal_identity_is_not_inferred_from_wall_clock() {
    let registry = cached_restored_registry(true);
    let mut record = to_record(&registry.processes.lock().unwrap()["historical-test"]);
    record.identity = None;
    let mut payload = serde_json::to_value(&record).unwrap();
    payload.as_object_mut().unwrap().remove("identity");
    let restored: ManagedProcessRecord = serde_json::from_value(payload).unwrap();
    assert!(entry_from_record(restored).identity.is_none());
    let exact = to_record(&registry.processes.lock().unwrap()["historical-test"]);
    let decoded: ManagedProcessRecord =
        serde_json::from_str(&serde_json::to_string(&exact).unwrap()).unwrap();
    assert_eq!(decoded.identity, exact.identity);
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    std::process::Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// `kill -0` treats zombies as alive. The crash-simulation test leaks
/// its registry (`mem::forget`), so killed children are never reaped by
/// their parent (this test process) and would read as alive forever —
/// check the process state instead. Real crashes reparent children to
/// init, which reaps them.
#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let output = std::process::Command::new("ps")
        .arg("-p")
        .arg(pid.to_string())
        .arg("-o")
        .arg("state=")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(output) if output.status.success() => {
            let state = String::from_utf8_lossy(&output.stdout).trim().to_string();
            !state.is_empty() && !state.starts_with('Z')
        }
        _ => false,
    }
}

/// True while ANY member of the process group is alive, even after the
/// leader exited.
#[cfg(unix)]
fn process_group_exists(pgid: u32) -> bool {
    std::process::Command::new("kill")
        .arg("-0")
        .arg("--")
        .arg(format!("-{pgid}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn wait_until(mut check: impl FnMut() -> bool) -> bool {
    for _ in 0..100 {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn temp_workdir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "liveagent-managed-process-{tag}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&dir).expect("temp dir should be created");
    dir
}

fn wait_for_log_content(
    registry: &ManagedProcessRegistry,
    process_id: &str,
    expected: &str,
) -> ManagedProcessLogResponse {
    let mut last_log = registry
        .read_log(process_id.to_string(), Some(1024))
        .expect("log should be readable");
    for _ in 0..150 {
        if last_log.content.contains(expected) {
            return last_log;
        }
        std::thread::sleep(Duration::from_millis(50));
        last_log = registry
            .read_log(process_id.to_string(), Some(1024))
            .expect("log should be readable");
    }
    last_log
}

#[test]
fn managed_process_echo_is_visible_while_running() {
    let temp_dir = temp_workdir("echo-flush");
    let registry = ManagedProcessRegistry::default();
    let started = registry
        .start(
            temp_dir.display().to_string(),
            "echo liveagent-managed-process-ready; sleep 30".to_string(),
            None,
            Some("flush test".to_string()),
            false,
            None,
        )
        .expect("process should start");
    let process_id = started.process.id.clone();
    let log = wait_for_log_content(&registry, &process_id, "liveagent-managed-process-ready");
    let status = registry
        .status(Some(process_id.clone()))
        .expect("status should work");
    assert!(
        log.content.contains("liveagent-managed-process-ready"),
        "periodic/early echo must appear in the log before the process exits; \
         running={} exit={:?} shell={} pid={} content={:?}",
        status.processes[0].running,
        status.processes[0].exit_code,
        started.process.shell,
        started.process.pid,
        log.content
    );
    assert!(
        status.processes[0].running,
        "echo should be visible while the managed process is still running"
    );
    let waited = registry
        .wait(process_id.clone(), Some(0), Some(5_000), Some(4096))
        .expect("wait should work");
    assert!(waited.content.contains("liveagent-managed-process-ready"));
    assert!(!waited.timed_out);
    assert!(waited.cursor > 0);

    let _ = registry.stop(process_id);
    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn managed_process_runs_logs_and_stops() {
    let temp_dir = temp_workdir("basic");

    let registry = ManagedProcessRegistry::default();
    let started = registry
        .start(
            temp_dir.display().to_string(),
            "printf 'ready\\n'; sleep 30".to_string(),
            None,
            Some("test process".to_string()),
            false,
            None,
        )
        .expect("process should start");
    let process_id = started.process.id.clone();

    let status = registry
        .status(Some(process_id.clone()))
        .expect("status should work");
    assert_eq!(status.processes.len(), 1);
    assert!(status.processes[0].running);
    assert!(!status.processes[0].isolated);

    let log = wait_for_log_content(&registry, &process_id, "ready");
    assert!(log.content.contains("ready"));

    let stopped = registry
        .stop(process_id.clone())
        .expect("process should stop");
    assert!(stopped.stopped);
    assert!(!stopped.process.expect("record should exist").running);

    let status = registry
        .status(Some(process_id))
        .expect("status after stop should work");
    assert_eq!(status.processes.len(), 1);
    assert!(!status.processes[0].running);

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn managed_process_registry_drop_stops_running_children() {
    let temp_dir = temp_workdir("drop");

    let pid = {
        let registry = ManagedProcessRegistry::default();
        let started = registry
            .start(
                temp_dir.display().to_string(),
                "sleep 30".to_string(),
                None,
                Some("drop test process".to_string()),
                false,
                None,
            )
            .expect("process should start");
        let pid = started.process.pid;
        assert!(process_exists(pid));
        pid
    };

    assert!(wait_until(|| !process_exists(pid)));

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn stop_kills_backgrounded_group_members() {
    let temp_dir = temp_workdir("group-stop");

    let registry = ManagedProcessRegistry::default();
    let started = registry
        .start(
            temp_dir.display().to_string(),
            "sleep 40 & sleep 40".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("process should start");
    let pid = started.process.pid;
    assert!(process_group_exists(pid));

    let stopped = registry
        .stop(started.process.id.clone())
        .expect("stop should work");
    assert!(stopped.stopped);
    assert!(
        wait_until(|| !process_group_exists(pid)),
        "background group member survived stop"
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn stop_kills_term_trapping_group_members() {
    let temp_dir = temp_workdir("term-trap");

    let registry = ManagedProcessRegistry::default();
    let started = registry
        .start(
            temp_dir.display().to_string(),
            // The backgrounded member ignores TERM while the foreground
            // leader dies to it quickly, exercising the graceful-return
            // stop path that must still sweep the group.
            "sh -c 'trap \"\" TERM; sleep 40' & sleep 40".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("process should start");
    let pid = started.process.pid;
    assert!(process_group_exists(pid));

    let stopped = registry
        .stop(started.process.id.clone())
        .expect("stop should work");
    assert!(stopped.stopped);
    assert!(
        wait_until(|| !process_group_exists(pid)),
        "TERM-trapping group member survived stop"
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn leader_exit_sweeps_stray_group_members() {
    let temp_dir = temp_workdir("group-sweep");

    let registry = ManagedProcessRegistry::default();
    let started = registry
        .start(
            temp_dir.display().to_string(),
            // Shell leader exits immediately; the backgrounded sleep
            // stays behind in the same process group.
            "sleep 40 & true".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("process should start");
    let pid = started.process.pid;

    assert!(wait_until(|| {
        let status = registry.status(None).expect("status should work");
        !status.processes[0].running
    }));
    assert!(
        wait_until(|| !process_group_exists(pid)),
        "stray group member survived leader exit"
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn shutdown_cleanup_kills_non_isolated_and_spares_isolated() {
    let temp_dir = temp_workdir("shutdown");

    let registry = ManagedProcessRegistry::default();
    let plain = registry
        .start(
            temp_dir.display().to_string(),
            "sleep 40".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("plain process should start");
    let isolated = registry
        .start(
            temp_dir.display().to_string(),
            "sleep 40".to_string(),
            None,
            None,
            true,
            None,
        )
        .expect("isolated process should start");

    registry.shutdown_cleanup();

    assert!(wait_until(|| !process_exists(plain.process.pid)));
    assert!(process_exists(isolated.process.pid));

    // Clean up the intentionally surviving isolated process.
    signal_process_tree_by_pid(isolated.process.pid, true);
    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn crash_residue_is_reaped_and_isolated_processes_are_restored() {
    let temp_dir = temp_workdir("reconcile");
    let db_path = temp_dir.join("journal.sqlite");

    let open_conn = || Connection::open(&db_path).expect("journal db should open");

    // Simulate a crashed previous run: start both flavors, then leak the
    // registry so neither Drop nor shutdown cleanup runs.
    let (plain_pid, isolated_id, isolated_pid) = {
        let registry = ManagedProcessRegistry::with_journal_conn(open_conn());
        let plain = registry
            .start(
                temp_dir.display().to_string(),
                "sleep 40".to_string(),
                None,
                None,
                false,
                None,
            )
            .expect("plain process should start");
        let isolated = registry
            .start(
                temp_dir.display().to_string(),
                "sleep 40".to_string(),
                None,
                Some("isolated service".to_string()),
                true,
                None,
            )
            .expect("isolated process should start");
        let ids = (
            plain.process.pid,
            isolated.process.id.clone(),
            isolated.process.pid,
        );
        std::mem::forget(registry);
        ids
    };
    assert!(process_alive(plain_pid));
    assert!(process_alive(isolated_pid));

    // Next launch.
    let registry = ManagedProcessRegistry::with_journal_conn(open_conn());
    registry.startup_reconcile().expect("reconcile should work");

    assert!(
        wait_until(|| !process_alive(plain_pid)),
        "crash residue survived reconcile"
    );
    assert!(process_alive(isolated_pid), "isolated process was killed");

    let snapshot = registry.snapshot().expect("snapshot should work");
    assert_eq!(snapshot.processes.len(), 1);
    let record = &snapshot.processes[0];
    assert_eq!(record.id, isolated_id);
    assert!(record.running && record.isolated && record.restored);

    // The restored entry is manageable without a Child handle.
    let stopped = registry
        .stop(isolated_id)
        .expect("restored process should stop");
    assert!(stopped.stopped);
    assert!(wait_until(|| !process_alive(isolated_pid)));

    // Journal must be empty afterwards.
    let conn = open_conn();
    let rows = journal::read_rows(&conn).expect("rows should read");
    assert!(rows.is_empty());

    let _ = fs::remove_dir_all(&temp_dir);
}

#[cfg(unix)]
#[test]
fn clear_drops_finished_records_only() {
    let temp_dir = temp_workdir("clear");

    let registry = ManagedProcessRegistry::default();
    let finished = registry
        .start(
            temp_dir.display().to_string(),
            "true".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("short process should start");
    let running = registry
        .start(
            temp_dir.display().to_string(),
            "sleep 40".to_string(),
            None,
            None,
            false,
            None,
        )
        .expect("long process should start");

    assert!(wait_until(|| {
        registry
            .status(Some(finished.process.id.clone()))
            .is_ok_and(|status| !status.processes[0].running)
    }));

    assert!(registry.clear(Some(running.process.id.clone())).is_err());

    let snapshot = registry.clear(None).expect("clear should work");
    assert_eq!(snapshot.processes.len(), 1);
    assert_eq!(snapshot.processes[0].id, running.process.id);

    let _ = registry.stop(running.process.id);
    let _ = fs::remove_dir_all(&temp_dir);
}
