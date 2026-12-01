use super::*;
use crate::runtime::data_home::write_pointer;

#[test]
fn another_process_cannot_claim_a_live_profiles_request() {
    const CHILD: &str = "OPENAGENT_TEST_COLD_START_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let default = std::env::current_dir().unwrap().join("profile");
        assert!(default.join(REQUEST_NAME).is_file());
        assert!(startup(&default, Duration::ZERO, |_| panic!(
            "copied while old process lived"
        ))
        .is_err());
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let default = tmp.path().join("profile");
    let target = tmp.path().join("target");
    let _old = startup(&default, Duration::ZERO, |_| unreachable!()).unwrap();
    queue(&default, &default, &target).unwrap();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("another_process_cannot_claim_a_live_profiles_request")
        .current_dir(tmp.path())
        .env(CHILD, "1")
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stdout)
    );
    assert!(String::from_utf8_lossy(&child.stdout).contains("1 passed"));
    assert!(default.join(REQUEST_NAME).exists());
    assert!(!target.exists());
}

#[test]
fn pending_move_waits_for_native_writers_and_copies_exit_saves() {
    let tmp = tempfile::tempdir().unwrap();
    let default = tmp.path().join("profile");
    let target = tmp.path().join("moved");
    let runtime = startup(&default, Duration::ZERO, |_| panic!("unexpected request")).unwrap();
    fs::write(default.join("settings"), b"before").unwrap();
    queue(&default, &default, &target).unwrap();
    assert!(queue(&default, &default, &tmp.path().join("other")).is_err());

    // The replacement was spawned before the old process exited. It must not
    // claim the request or copy even one file while native callbacks can run.
    assert!(startup(&default, Duration::ZERO, |_| panic!("premature result")).is_err());
    assert!(default.join(REQUEST_NAME).exists());
    assert_eq!(read_pointer(&default), None);
    assert!(!target.exists());
    fs::write(default.join("cron-run"), b"completed").unwrap();
    fs::write(default.join("settings"), b"after!").unwrap();
    fs::write(default.join("window-state.json"), b"exit save").unwrap();
    drop(runtime);

    let mut notifications = Vec::new();
    let _new = startup(&default, Duration::ZERO, |result| {
        notifications.push(result)
    })
    .unwrap();
    assert!(matches!(&notifications[..], [Ok(_)]));
    assert_eq!(read_pointer(&default).as_ref(), Some(&target));
    for name in ["cron-run", "settings", "window-state.json"] {
        assert_eq!(
            fs::read(target.join(name)).unwrap(),
            fs::read(default.join(name)).unwrap()
        );
    }
    assert!(!target.join(REQUEST_NAME).exists());
    assert!(lease(&target, true, Duration::ZERO).is_err());
}

#[test]
fn busy_custom_source_or_target_cannot_be_migrated() {
    for busy_source in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("default");
        let source = tmp.path().join("custom");
        let target = tmp.path().join("target");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("config"), b"old").unwrap();
        write_pointer(&default, Some(&source)).unwrap();
        let _other_profile = lease(
            if busy_source { &source } else { &target },
            false,
            Duration::ZERO,
        )
        .unwrap();
        queue(&default, &source, &target).unwrap();
        let mut notifications = Vec::new();
        let _runtime = startup(&default, Duration::ZERO, |r| notifications.push(r)).unwrap();
        assert!(matches!(&notifications[..], [Err(_)]));
        assert_eq!(read_pointer(&default), Some(source));
        assert!(!target.join("config").exists());
        assert!(!default.join(REQUEST_NAME).exists());
    }
}

#[test]
fn target_is_revalidated_after_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let default = tmp.path().join("default");
    let target = tmp.path().join("target");
    fs::create_dir(&default).unwrap();
    validate_target(&default, &target, &default).unwrap();
    queue(&default, &default, &target).unwrap();
    fs::create_dir(&target).unwrap();
    fs::write(target.join("unrelated"), b"keep").unwrap();
    let mut notifications = Vec::new();
    let _runtime = startup(&default, Duration::ZERO, |r| notifications.push(r)).unwrap();
    assert!(matches!(&notifications[..], [Err(_)]));
    assert_eq!(read_pointer(&default), None);
    assert_eq!(fs::read(target.join("unrelated")).unwrap(), b"keep");
}

#[test]
fn changed_source_is_not_replayed_from_stale_request() {
    let tmp = tempfile::tempdir().unwrap();
    let default = tmp.path().join("default");
    let target = tmp.path().join("target");
    fs::create_dir(&default).unwrap();
    queue(&default, &default, &target).unwrap();
    let custom = tmp.path().join("custom");
    write_pointer(&default, Some(&custom)).unwrap();
    let mut notifications = Vec::new();
    let _runtime = startup(&default, Duration::ZERO, |r| notifications.push(r)).unwrap();
    assert!(matches!(&notifications[..], [Err(_)]));
    assert_eq!(read_pointer(&default), Some(custom));
    assert!(!target.exists());
}
