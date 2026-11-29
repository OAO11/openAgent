//! Identity-checked termination for journal/restored processes. Display/probe
//! caches must never authorize a signal. Missing identity and probe errors are
//! fail-closed; a dead/reused PID is a successful no-op, not a termination.
use std::io;
use std::process::Child;
use std::time::Duration;

#[cfg(windows)]
#[path = "process_identity_windows.rs"]
mod windows;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "platform", rename_all = "snake_case")]
pub enum ProcessIdentity {
    // Preserve all 100ns ticks: milliseconds/tolerances can accept a reused PID.
    Windows { creation_time_100ns: u64 },
    // ps etime is only second-resolution. This is best effort, NOT a Unix
    // equivalent of a Windows process handle (or Linux pidfd).
    Unix { started_at_ms: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IdentityProbe {
    Alive(ProcessIdentity),
    Dead,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IdentityMatch {
    Matching,
    Gone,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TreeTermination {
    Terminated,
    Gone,
}

pub(crate) fn match_identity(
    expected: Option<ProcessIdentity>,
    actual: IdentityProbe,
) -> IdentityMatch {
    match (expected, actual) {
        (_, IdentityProbe::Dead) => IdentityMatch::Gone,
        (Some(expected), IdentityProbe::Alive(actual)) => {
            let same = match (expected, actual) {
                (
                    ProcessIdentity::Unix { started_at_ms: a },
                    ProcessIdentity::Unix { started_at_ms: b },
                ) => a.abs_diff(b) <= 2_000,
                _ => expected == actual,
            };
            if same {
                IdentityMatch::Matching
            } else {
                IdentityMatch::Gone
            }
        }
        _ => IdentityMatch::Unknown,
    }
}

fn require_identity(expected: Option<ProcessIdentity>, actual: IdentityProbe) -> io::Result<bool> {
    match match_identity(expected, actual) {
        IdentityMatch::Matching => Ok(true),
        IdentityMatch::Gone => Ok(false),
        IdentityMatch::Unknown => Err(io::Error::new(io::ErrorKind::PermissionDenied,
            "Process identity could not be verified; refusing to signal (legacy journal rows may lack an OS identity)")),
    }
}

pub(crate) fn probe_process_identity(pid: u32) -> IdentityProbe {
    #[cfg(windows)]
    {
        windows::probe(pid)
    }
    #[cfg(not(windows))]
    {
        match super::probe_process_start_time(pid) {
            super::ProcessProbe::Alive { started_at_ms } => {
                IdentityProbe::Alive(ProcessIdentity::Unix { started_at_ms })
            }
            super::ProcessProbe::Dead => IdentityProbe::Dead,
            super::ProcessProbe::Unknown => IdentityProbe::Unknown,
        }
    }
}

pub(crate) fn child_process_identity(child: &Child) -> Option<ProcessIdentity> {
    #[cfg(windows)]
    {
        windows::child_identity(child)
    }
    #[cfg(not(windows))]
    {
        match probe_process_identity(child.id()) {
            IdentityProbe::Alive(identity) => Some(identity),
            _ => None,
        }
    }
}

pub(crate) fn terminate_process_tree_with_identity(
    pid: u32,
    expected: Option<ProcessIdentity>,
    grace: Duration,
) -> io::Result<TreeTermination> {
    if pid == 0 || pid == std::process::id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Refusing to terminate the host process",
        ));
    }
    #[cfg(windows)]
    {
        let _ = grace;
        windows::terminate(pid, expected)
    }
    #[cfg(unix)]
    {
        terminate_unix_group(pid, expected, grace)
    }
    #[cfg(not(any(windows, unix)))]
    {
        terminate_with_probe(
            expected,
            grace,
            || probe_process_identity(pid),
            |force| super::signal_process_tree_by_pid(pid, force),
        )
    }
}

// Kept separate to test stale/Unknown/reuse decisions without signalling any
// OS process. On Unix recheck before BOTH signals, including after grace.
#[cfg(any(not(windows), test))]
fn terminate_with_probe(
    expected: Option<ProcessIdentity>,
    grace: Duration,
    mut probe: impl FnMut() -> IdentityProbe,
    mut signal: impl FnMut(bool),
) -> io::Result<TreeTermination> {
    if !require_identity(expected, probe())? {
        return Ok(TreeTermination::Gone);
    }
    signal(false);
    let deadline = std::time::Instant::now() + grace;
    loop {
        if !require_identity(expected, probe())? {
            return Ok(TreeTermination::Terminated);
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    // No blind post-leader-exit KILL: the group number may now be reused.
    // ps + kill still has a platform-level TOCTOU window; never claim otherwise.
    if require_identity(expected, probe())? {
        signal(true);
    }
    Ok(TreeTermination::Terminated)
}

// Snapshot group membership before TERM so a verified, surviving member can
// authorize the final sweep even when the shell leader has exited. POSIX does
// not recycle a process-group ID while that group has members. ps + kill is
// still non-atomic and second-resolution, unlike the Windows handle path.
#[cfg(unix)]
fn unix_group_members(group: u32) -> io::Result<Vec<(u32, ProcessIdentity)>> {
    use std::process::{Command, Stdio};
    let output = Command::new("ps")
        .args(["-A", "-o", "pid=,pgid=,etime="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other("Cannot verify process group membership"));
    }
    let now = super::unix_now_ms();
    let mut members = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut fields = line.split_whitespace();
        let pid = fields.next().and_then(|s| s.parse::<u32>().ok());
        let pgid = fields.next().and_then(|s| s.parse::<u32>().ok());
        if pgid != Some(group) {
            continue;
        }
        let elapsed = fields.next().and_then(super::parse_ps_etime_ms);
        match (pid, elapsed) {
            (Some(pid), Some(elapsed)) if pid != std::process::id() => {
                members.push((
                    pid,
                    ProcessIdentity::Unix {
                        started_at_ms: now.saturating_sub(elapsed),
                    },
                ));
            }
            _ => return Err(io::Error::other("Cannot verify process group identity")),
        }
    }
    Ok(members)
}

#[cfg(unix)]
fn terminate_unix_group(
    pid: u32,
    expected: Option<ProcessIdentity>,
    grace: Duration,
) -> io::Result<TreeTermination> {
    if !require_identity(expected, probe_process_identity(pid))? {
        return Ok(TreeTermination::Gone);
    }
    let before = unix_group_members(pid)?;
    let mut forced = false;
    let outcome = terminate_with_probe(
        expected,
        grace,
        || probe_process_identity(pid),
        |force| {
            forced |= force;
            super::signal_process_tree_by_pid(pid, force);
        },
    )?;
    if outcome == TreeTermination::Terminated && !forced {
        let after = unix_group_members(pid)?;
        if group_has_verified_survivor(&before, &after) {
            super::signal_process_tree_by_pid(pid, true);
        }
    }
    Ok(outcome)
}

#[cfg(any(unix, test))]
fn group_has_verified_survivor(
    before: &[(u32, ProcessIdentity)],
    after: &[(u32, ProcessIdentity)],
) -> bool {
    before.iter().any(|(pid, identity)| {
        after.iter().any(|(actual_pid, actual)| {
            pid == actual_pid
                && match_identity(Some(*identity), IdentityProbe::Alive(*actual))
                    == IdentityMatch::Matching
        })
    })
}

#[cfg(windows)]
pub(super) fn signal_child_tree(child: &Child) -> io::Result<()> {
    windows::signal_child(child)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ORIGINAL: ProcessIdentity = ProcessIdentity::Windows {
        creation_time_100ns: 100_000,
    };

    #[test]
    fn group_sweep_requires_a_pre_term_member_with_matching_identity() {
        let before = [
            (10, ORIGINAL),
            (
                11,
                ProcessIdentity::Windows {
                    creation_time_100ns: 200_000,
                },
            ),
        ];
        assert!(group_has_verified_survivor(
            &before,
            &[(
                11,
                ProcessIdentity::Windows {
                    creation_time_100ns: 200_000
                }
            )]
        ));
        assert!(!group_has_verified_survivor(&before, &[]));
        assert!(!group_has_verified_survivor(
            &before,
            &[(
                11,
                ProcessIdentity::Windows {
                    creation_time_100ns: 200_001
                }
            )]
        ));
        assert!(!group_has_verified_survivor(&before, &[(12, ORIGINAL)]));
    }

    #[test]
    fn fresh_probe_rejects_unknown_dead_reused_and_missing_identity() {
        for (expected, fresh, want) in [
            (Some(ORIGINAL), IdentityProbe::Unknown, None),
            (None, IdentityProbe::Alive(ORIGINAL), None),
            (
                Some(ORIGINAL),
                IdentityProbe::Dead,
                Some(TreeTermination::Gone),
            ),
            // Reuse in the very same millisecond must not match on Windows.
            (
                Some(ORIGINAL),
                IdentityProbe::Alive(ProcessIdentity::Windows {
                    creation_time_100ns: 100_001,
                }),
                Some(TreeTermination::Gone),
            ),
        ] {
            let mut signals = Vec::new();
            let result = terminate_with_probe(
                expected,
                Duration::ZERO,
                || fresh,
                |force| signals.push(force),
            );
            assert_eq!(result.ok(), want);
            assert!(signals.is_empty());
        }
    }

    #[test]
    fn matching_identity_terminates_but_rechecks_before_force() {
        let mut signals = Vec::new();
        assert_eq!(
            terminate_with_probe(
                Some(ORIGINAL),
                Duration::ZERO,
                || IdentityProbe::Alive(ORIGINAL),
                |f| signals.push(f)
            )
            .unwrap(),
            TreeTermination::Terminated
        );
        assert_eq!(signals, [false, true]);
        for after_term in [
            IdentityProbe::Unknown,
            IdentityProbe::Dead,
            IdentityProbe::Alive(ProcessIdentity::Windows {
                creation_time_100ns: 100_001,
            }),
        ] {
            let mut probes = [IdentityProbe::Alive(ORIGINAL), after_term].into_iter();
            let mut signals = Vec::new();
            let result = terminate_with_probe(
                Some(ORIGINAL),
                Duration::ZERO,
                || probes.next().unwrap(),
                |f| signals.push(f),
            );
            assert_eq!(signals, [false]);
            assert_eq!(result.is_err(), after_term == IdentityProbe::Unknown);
        }
    }

    #[test]
    fn unix_probe_tolerance_is_bounded_and_overflow_safe() {
        let identity = Some(ProcessIdentity::Unix {
            started_at_ms: 10_000,
        });
        assert_eq!(
            match_identity(
                identity,
                IdentityProbe::Alive(ProcessIdentity::Unix {
                    started_at_ms: 11_000
                })
            ),
            IdentityMatch::Matching
        );
        assert_eq!(
            match_identity(
                identity,
                IdentityProbe::Alive(ProcessIdentity::Unix {
                    started_at_ms: 12_001
                })
            ),
            IdentityMatch::Gone
        );
        assert_eq!(
            match_identity(
                Some(ProcessIdentity::Unix {
                    started_at_ms: i64::MIN
                }),
                IdentityProbe::Alive(ProcessIdentity::Unix {
                    started_at_ms: i64::MAX
                })
            ),
            IdentityMatch::Gone
        );
    }
}
