use std::fs;
use std::io;
use std::path::Path;
use std::process::Command;

pub(super) fn configure(command: &mut Command, data_root: &Path) -> io::Result<()> {
    let tmp = data_root.join("tmp");
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut private = builder;
        private.mode(0o700);
        private
    };
    match builder.create(&tmp) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e),
    }
    let metadata = fs::symlink_metadata(&tmp)?;
    #[cfg(windows)]
    let linked = std::os::windows::fs::MetadataExt::file_attributes(&metadata) & 0x400 != 0;
    #[cfg(not(windows))]
    let linked = metadata.file_type().is_symlink();
    if linked || !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a plain tmp directory",
        ));
    }
    for key in ["TMP", "TEMP", "TMPDIR"] {
        command.env(key, &tmp);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    static ID: AtomicU32 = AtomicU32::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!(
                "oa-runtime-{}-{}",
                std::process::id(),
                ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn child_reuses_private_tmp_without_clearing_logs() {
        let root = Fixture::new();
        let mut cmd = Command::new("test-child");
        configure(&mut cmd, &root.0).unwrap();
        let tmp = root.0.join("tmp");
        assert!(tmp.is_dir());
        for key in ["TEMP", "TMP", "TMPDIR"] {
            assert!(cmd
                .get_envs()
                .any(|(k, v)| k == OsStr::new(key) && v == Some(tmp.as_os_str())));
        }
        let log = tmp.join("active.log");
        fs::write(&log, "existing").unwrap();
        configure(&mut cmd, &root.0).unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap(), "existing");
    }

    #[cfg(windows)]
    #[test]
    fn real_child_writes_under_data_tmp() {
        let root = Fixture::new();
        let mut cmd = Command::new("powershell.exe");
        configure(&mut cmd, &root.0).unwrap();
        let result = cmd.args(["-NoProfile", "-NonInteractive", "-Command",
            "[IO.File]::WriteAllText([IO.Path]::Combine([IO.Path]::GetTempPath(),'child.log'),'ok')"]).output().unwrap();
        assert!(result.status.success());
        assert_eq!(
            fs::read(root.0.join("tmp").join("child.log")).unwrap(),
            b"ok"
        );
    }

    #[cfg(windows)]
    #[test]
    fn refuses_directory_junction() {
        let root = Fixture::new();
        fs::create_dir(root.0.join("other")).unwrap();
        let made = Command::new("cmd.exe")
            .current_dir(&root.0)
            .args(["/d", "/c", "mklink /J tmp other"])
            .output()
            .unwrap();
        assert!(made.status.success());
        assert!(configure(&mut Command::new("test-child"), &root.0).is_err());
    }

    #[test]
    fn refuses_file_instead_of_falling_back_to_system_temp() {
        let root = Fixture::new();
        fs::write(root.0.join("tmp"), "keep").unwrap();
        let mut cmd = Command::new("test-child");
        assert!(configure(&mut cmd, &root.0).is_err());
        assert_eq!(cmd.get_envs().count(), 0);
    }
}
