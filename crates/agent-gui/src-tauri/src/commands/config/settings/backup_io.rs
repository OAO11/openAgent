use sha2::{Digest as _, Sha256};

fn backup_digest(raw: &str) -> String {
    Sha256::digest(raw.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn backup_digest_matches_sha256_of_exact_file_contents() {
    assert_eq!(
        backup_digest("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_ne!(backup_digest("abc"), backup_digest("abc\n"));
}

#[tauri::command]
pub async fn settings_backup_export(state: tauri::State<'_, Arc<KBrainBackendState>>) -> Result<Option<String>, String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let Some(target) = rfd::FileDialog::new().set_file_name(format!("openagent-config-{}.json", now_ms()))
            .add_filter("openAgent 配置", &["json"]).save_file() else { return Ok(None); };
        let backend = NativeBackupBackend::new(&state)?;
        let mut conn = open_db()?;
        let tx = conn.transaction().map_err(|_| "无法读取本地配置")?;
        let mut snapshot = collect_local_backup_domains(&tx)?;
        collect_provider_metadata(&mut snapshot, &backend)?;
        preflight_backup(&snapshot)?;
        write_backup_document(&target, &snapshot)?;
        Ok(Some(target.to_string_lossy().into_owned()))
    }).await.map_err(|_| "配置导出任务中断")?
}

#[tauri::command]
pub async fn settings_backup_peek_import(state: tauri::State<'_, Arc<KBrainBackendState>>, path: Option<String>) -> Result<Option<BackupImportPreview>, String> {
    let state=Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let target = match path {
            Some(value) => PathBuf::from(value),
            None => {
                let Some(picked) = rfd::FileDialog::new().add_filter("openAgent 配置", &["json"]).pick_file() else { return Ok(None); };
                picked
            }
        };
        let raw = read_backup_file(&target)?;
        let (mut snapshot, manifest) = parse_backup_document(&raw)?;
        preflight_backup(&snapshot)?;
        if snapshot.providers.is_some() {
            let mut before=BackupSnapshot::default();
            collect_provider_metadata(&mut before,&NativeBackupBackend::new(&state)?)?;
            prepare_provider_merge(&mut snapshot,&before)?;
        }
        Ok(Some(BackupImportPreview { path: target.to_string_lossy().into_owned(), digest: backup_digest(&raw), manifest }))
    }).await.map_err(|_| "配置预检任务中断")?
}

#[tauri::command]
pub async fn settings_backup_apply_import(state: tauri::State<'_, Arc<KBrainBackendState>>, path: String, digest: String) -> Result<BackupApplyOutcome, String> {
    static IMPORT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = IMPORT_LOCK.lock().map_err(|_| "导入锁无效")?;
        let raw = read_backup_file(Path::new(&path))?;
        if backup_digest(&raw) != digest { return Err("备份文件已改变，请重新预检".into()); }
        let (snapshot, _) = parse_backup_document(&raw)?;
        let backend=snapshot.providers.is_some().then(||NativeBackupBackend::new(&state)).transpose()?;
        apply_backup_snapshot(&mut open_db()?, backend.as_ref().map(|v|v as &dyn BackupBackend), snapshot)
    }).await.map_err(|_| "导入任务中断，请核对本机配置与导入前备份")?
}
