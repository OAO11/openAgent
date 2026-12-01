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
