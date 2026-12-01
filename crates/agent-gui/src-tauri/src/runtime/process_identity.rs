//! Identity-checked termination for journal/restored processes. Display/probe
//! caches must never authorize a signal. Missing identity and probe errors are
//! fail-closed; a dead/reused PID is a successful no-op, not a termination.
use std::io;
use std::process::Child;
use std::time::Duration;

#[path = "process_identity_windows.rs"]
mod windows;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "platform", rename_all = "snake_case")]
pub enum ProcessIdentity {
    // Preserve all 100ns ticks: milliseconds/tolerances can accept a reused PID.
    Windows {
        creation_time_100ns: u64,
    },
    // Unknown journal formats must not authorize process termination.
    #[serde(other)]
    Unsupported,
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
        (
            Some(ProcessIdentity::Windows {
                creation_time_100ns: expected,
            }),
            IdentityProbe::Alive(ProcessIdentity::Windows {
                creation_time_100ns: actual,
            }),
        ) => {
            if expected == actual {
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
    {
        windows::probe(pid)
    }
}

pub(crate) fn child_process_identity(child: &Child) -> Option<ProcessIdentity> {
    {
        windows::child_identity(child)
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
    {
        let _ = grace;
        windows::terminate(pid, expected)
    }
}

// Kept separate to test stale/Unknown/reuse decisions without signalling any
// OS process. Recheck before escalation, including after grace.
#[cfg(test)]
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

#[cfg(test)]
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
    fn unsupported_journal_identity_never_matches() {
        let old = serde_json::from_str::<ProcessIdentity>(
            r#"{"platform":"legacy","started_at_ms":10000}"#,
        )
        .unwrap();
        assert_eq!(
            match_identity(Some(old), IdentityProbe::Alive(ORIGINAL)),
            IdentityMatch::Unknown
        );
        assert_eq!(
            match_identity(Some(old), IdentityProbe::Alive(old)),
            IdentityMatch::Unknown
        );
    }
}
