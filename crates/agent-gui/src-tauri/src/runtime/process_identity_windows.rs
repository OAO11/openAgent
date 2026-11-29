//! Windows termination never hands a verified PID to taskkill. Every target
//! is opened once, checked using GetProcessTimes, and terminated through THAT
//! handle. Root/ancestor handles stay open until the whole operation finishes.
use super::{IdentityProbe, ProcessIdentity, TreeTermination};
use std::collections::HashSet;
use std::io;
use std::os::windows::io::AsRawHandle;
use std::process::Child;
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, FILETIME, HANDLE,
    INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, TerminateProcess, WaitForSingleObject,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};

const EPOCH_OFFSET: u64 = 116_444_736_000_000_000;
struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

#[derive(Clone, Copy)]
struct Times {
    creation: u64,
    exit: u64,
}
fn ticks(time: FILETIME) -> u64 {
    ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64
}
fn times(handle: HANDLE) -> io::Result<Times> {
    let mut creation = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = creation;
    let mut kernel = creation;
    let mut user = creation;
    if unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Times {
        creation: ticks(creation),
        exit: ticks(exit),
    })
}
fn alive(handle: HANDLE) -> io::Result<bool> {
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => Ok(false),
        WAIT_TIMEOUT => Ok(true),
        _ => Err(io::Error::last_os_error()),
    }
}
fn open(pid: u32, terminate: bool) -> io::Result<Option<Handle>> {
    let rights = PROCESS_QUERY_LIMITED_INFORMATION
        | PROCESS_SYNCHRONIZE
        | if terminate { PROCESS_TERMINATE } else { 0 };
    let handle = unsafe { OpenProcess(rights, 0, pid) };
    if !handle.is_null() {
        return Ok(Some(Handle(handle)));
    }
    // Access denied is Unknown, NOT proof that a process exited.
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
        Ok(None)
    } else {
        Err(error)
    }
}

pub(super) fn probe(pid: u32) -> IdentityProbe {
    let result = (|| -> io::Result<IdentityProbe> {
        let Some(handle) = open(pid, false)? else {
            return Ok(IdentityProbe::Dead);
        };
        if !alive(handle.0)? {
            return Ok(IdentityProbe::Dead);
        }
        Ok(IdentityProbe::Alive(ProcessIdentity::Windows {
            creation_time_100ns: times(handle.0)?.creation,
        }))
    })();
    result.unwrap_or(IdentityProbe::Unknown)
}

pub(super) fn child_identity(child: &Child) -> Option<ProcessIdentity> {
    // Child owns this handle, even if it exits while we capture its identity.
    times(child.as_raw_handle())
        .ok()
        .map(|t| ProcessIdentity::Windows {
            creation_time_100ns: t.creation,
        })
}

#[derive(Clone, Copy)]
struct Relation {
    pid: u32,
    parent: u32,
}
fn snapshot() -> io::Result<(u64, Vec<Relation>)> {
    // Conservatively exclude processes created after discovery began; some
    // legitimate new descendants may be skipped along with reused PIDs.
    let cutoff = EPOCH_OFFSET
        + (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos()
            / 100) as u64;
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let handle = Handle(raw);
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut ok = unsafe { Process32FirstW(handle.0, &mut entry) };
    let mut rows = Vec::new();
    while ok != 0 {
        rows.push(Relation {
            pid: entry.th32ProcessID,
            parent: entry.th32ParentProcessID,
        });
        ok = unsafe { Process32NextW(handle.0, &mut entry) };
    }
    if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
        return Err(io::Error::last_os_error());
    }
    Ok((cutoff, rows))
}

fn child_belongs(parent: Times, child: Times, cutoff: u64) -> bool {
    child.creation > parent.creation
        && child.creation <= cutoff
        && (parent.exit == 0 || child.creation < parent.exit)
}

fn descendants(root_pid: u32, root: HANDLE) -> io::Result<Vec<Handle>> {
    let (cutoff, rows) = snapshot()?;
    let mut parents = vec![(root_pid, root)];
    let mut handles = Vec::new();
    let mut seen = HashSet::from([root_pid]);
    let mut index = 0;
    while index < parents.len() {
        let (parent_pid, parent_handle) = parents[index];
        index += 1;
        // The handle identifies this exact parent's lifetime, including its
        // exit time if it exited during discovery. An old orphan bearing a
        // reused parent PID cannot pass these lifetime bounds.
        for row in rows.iter().filter(|r| r.parent == parent_pid) {
            if !seen.insert(row.pid) {
                continue;
            }
            if row.pid == std::process::id() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "Refusing to terminate a tree containing the host",
                ));
            }
            let Some(child) = open(row.pid, true)? else {
                continue;
            };
            if !alive(child.0)? {
                continue;
            }
            if !child_belongs(times(parent_handle)?, times(child.0)?, cutoff) {
                continue;
            }
            // Re-read parent PID AFTER opening the candidate. Both child and
            // ancestor kernel objects are now pinned by handles, so their IDs
            // cannot be recycled during this check. A stale discovery row
            // must not substitute an unrelated process with a reused PID;
            // timestamps alone are insufficient if the wall clock changes.
            let (_, current) = snapshot()?;
            if !current
                .iter()
                .any(|r| r.pid == row.pid && r.parent == parent_pid)
            {
                continue;
            }
            parents.push((row.pid, child.0));
            handles.push(child);
        }
    }
    Ok(handles)
}

fn terminate_handle(handle: HANDLE) -> io::Result<()> {
    if !alive(handle)? {
        return Ok(());
    }
    if unsafe { TerminateProcess(handle, 1) } != 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // A natural exit racing termination is harmless, but access errors are not.
    if !alive(handle)? {
        Ok(())
    } else {
        Err(error)
    }
}

fn kill_tree(pid: u32, root: HANDLE) -> io::Result<()> {
    let children = descendants(pid, root)?;
    // Stop the root before its children to reduce further spawning. This is
    // a verified snapshot, not a Job Object: concurrently spawned descendants
    // may escape, but no unverified PID is ever signalled.
    terminate_handle(root)?;
    let mut error = None;
    for child in children.iter().rev() {
        if let Err(e) = terminate_handle(child.0) {
            error.get_or_insert(e);
        }
    }
    match error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

pub(super) fn terminate(
    pid: u32,
    expected: Option<ProcessIdentity>,
) -> io::Result<TreeTermination> {
    let Some(root) = open(pid, true)? else {
        return Ok(TreeTermination::Gone);
    };
    if !alive(root.0)? {
        return Ok(TreeTermination::Gone);
    }
    let actual = IdentityProbe::Alive(ProcessIdentity::Windows {
        creation_time_100ns: times(root.0)?.creation,
    });
    if !super::require_identity(expected, actual)? {
        return Ok(TreeTermination::Gone);
    }
    kill_tree(pid, root.0)?;
    Ok(TreeTermination::Terminated)
}

pub(super) fn signal_child(child: &Child) -> io::Result<()> {
    if child.id() == std::process::id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Refusing to terminate the host",
        ));
    }
    // Unlike restored records, a Child retains its original kernel handle;
    // even after try_wait, never replace it with a PID-only taskkill sweep.
    kill_tree(child.id(), child.as_raw_handle())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn descendants_must_fit_the_verified_parent_lifetime_and_snapshot() {
        let parent = Times {
            creation: 100,
            exit: 300,
        };
        assert!(child_belongs(
            parent,
            Times {
                creation: 200,
                exit: 0
            },
            250
        ));
        assert!(!child_belongs(
            parent,
            Times {
                creation: 99,
                exit: 0
            },
            250
        ));
        assert!(!child_belongs(
            parent,
            Times {
                creation: 301,
                exit: 0
            },
            400
        ));
        assert!(!child_belongs(
            parent,
            Times {
                creation: 251,
                exit: 0
            },
            250
        ));
    }

    // Dedicated child only; never target a machine's existing processes.
    struct TestChild(Child);
    impl Drop for TestChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn test_child() -> TestChild {
        let mut command = std::process::Command::new("powershell.exe");
        super::super::super::configure_child_process_group(&mut command);
        TestChild(
            command
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Start-Sleep -Seconds 60",
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        )
    }
    #[test]
    fn windows_uses_exact_identity_and_preserves_unmatched_test_child() {
        let mut child = test_child();
        let identity = child_identity(&child.0).unwrap();
        let ProcessIdentity::Windows {
            creation_time_100ns,
        } = identity
        else {
            unreachable!()
        };
        assert_eq!(
            terminate(
                child.0.id(),
                Some(ProcessIdentity::Windows {
                    creation_time_100ns: creation_time_100ns + 1
                })
            )
            .unwrap(),
            TreeTermination::Gone
        );
        assert!(child.0.try_wait().unwrap().is_none());
        assert!(terminate(child.0.id(), None).is_err());
        assert!(child.0.try_wait().unwrap().is_none());
        assert_eq!(
            terminate(child.0.id(), Some(identity)).unwrap(),
            TreeTermination::Terminated
        );
        child.0.wait().unwrap();
    }
    #[test]
    fn held_handle_remains_bound_after_test_child_exits() {
        let mut child = test_child();
        let handle = open(child.0.id(), true).unwrap().unwrap();
        let creation = times(handle.0).unwrap().creation;
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        assert!(!alive(handle.0).unwrap());
        assert_eq!(times(handle.0).unwrap().creation, creation);
        terminate_handle(handle.0).unwrap();
    }
}
