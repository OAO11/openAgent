// Use the same writers in the in-memory preflight and inside the real transaction.
fn write_backup_local_domains(
    conn: &Connection,
    snapshot: &BackupSnapshot,
    workdir: &str,
) -> Result<(), String> {
    if let Some(value) = &snapshot.mcp {
        write_mcp(conn, value.clone()).map_err(|_| "备份 mcp 配置或写入无效")?;
    }
    if let Some(value) = &snapshot.agents {
        write_agents(conn, value.clone()).map_err(|_| "备份 agents 配置或写入无效")?;
    }
    if let Some(value) = &snapshot.system {
        write_system_with_default_workdir(conn, merge_portable_system(conn, value)?, workdir)?;
    }
    if let Some(value) = &snapshot.model_failover {
        write_model_failover(conn, value.clone())?;
    }
    Ok(())
}

fn preflight_backup(snapshot: &BackupSnapshot) -> Result<(), String> {
    validate_backup_snapshot(snapshot)?;
    if let Some(providers) = &snapshot.providers {
        let mut ids = HashSet::new();
        for item in providers.as_array().ok_or("providers 必须是数组")? {
            let id = item["id"].as_str().ok_or("providers 缺少 id")?;
            if id.trim().is_empty() || id.trim() != id || !ids.insert(id) {
                return Err("providers id 为空或重复".into());
            }
            check_provider_import(item)?;
            if let Some(models) = item.get("models") {
                let mut model_ids = HashSet::new();
                for model in models.as_array().ok_or("providers.models 必须是数组")? {
                    let id = model
                        .as_str()
                        .or_else(|| model["id"].as_str())
                        .filter(|v| !v.trim().is_empty())
                        .ok_or("providers.models 缺少 id")?;
                    if !model_ids.insert(id) {
                        return Err("providers.models id 重复".into());
                    }
                }
            }
        }
        if let Some(selection) = &snapshot.provider_default {
            if selection.provider.is_empty() != selection.model.is_empty()
                || !selection.provider.is_empty() && !ids.contains(selection.provider.as_str())
            {
                return Err("默认模型引用无效".into());
            }
        }
    } else if snapshot.provider_default.is_some() {
        return Err("缺少默认模型对应的服务商域".into());
    }
    if let Some(mcp) = &snapshot.mcp {
        let servers = mcp["servers"].as_array().ok_or("mcp.servers 必须是数组")?;
        let ids: HashSet<_> = servers.iter().filter_map(|v| v["id"].as_str()).collect();
        if let Some(selected) = mcp["selected"].as_array() {
            if selected
                .iter()
                .any(|v| !v.as_str().is_some_and(|id| ids.contains(id)))
            {
                return Err("mcp.selected 引用了未知服务".into());
            }
        }
    }
    if let Some(system) = snapshot.system.as_ref().and_then(Value::as_object) {
        for key in SYSTEM_PORTABLE_BACKUP_KEYS {
            let Some(val) = system.get(*key) else {
                continue;
            };
            let valid = match *key {
                SYSTEM_TOOL_POLICIES_KEY => val.as_object().is_some_and(|map| {
                    map.values()
                        .all(|v| matches!(v.as_str(), Some("allow" | "ask" | "deny")))
                }),
                SYSTEM_COMMAND_SAFETY_MODE_KEY => val
                    .as_str()
                    .is_some_and(|v| COMMAND_SAFETY_MODES.contains(&v)),
                SYSTEM_BROWSER_AUTOMATION_MODE_KEY => val
                    .as_str()
                    .is_some_and(|v| BROWSER_AUTOMATION_MODES.contains(&v)),
                _ => val.is_string(),
            };
            if !valid {
                return Err(format!("备份 system.{key} 无效"));
            }
        }
    }
    if let Some(groups) = snapshot.model_failover.as_ref().and_then(Value::as_object) {
        for group in groups.values() {
            if !group.is_object() {
                return Err("modelFailover 分组必须是对象".into());
            }
            if let Some(queue) = group.get("queue") {
                for entry in queue.as_array().ok_or("modelFailover.queue 必须是数组")? {
                    if entry
                        .as_str()
                        .or_else(|| entry["customProviderId"].as_str())
                        .is_none_or(|id| id.trim().is_empty())
                    {
                        return Err("modelFailover.queue 条目无效".into());
                    }
                }
            }
        }
    }
    let scratch = Connection::open_in_memory().map_err(|_| "不能创建预检数据库")?;
    initialize_schema(&scratch)?;
    write_backup_local_domains(&scratch, snapshot, "/backup-preflight")
}

fn remap_backup_providers(snapshot: &mut BackupSnapshot, local: &Value) {
    if let (Some(incoming), Some(local)) = (
        snapshot.providers.as_ref().and_then(Value::as_array),
        local.as_array(),
    ) {
        let map = build_provider_id_map(incoming, local);
        rewrite_snapshot_provider_ids(snapshot, &map);
    }
}

// Snapshot only the domains being changed. An empty local table is an explicit empty
// domain in a recovery file, not a missing domain (which would skip restoration).
fn capture_before(
    conn: &Connection,
    next: &BackupSnapshot,
    backend: Option<&dyn BackupBackend>,
    workdir: &str,
) -> Result<BackupSnapshot, String> {
    let mut before = BackupSnapshot::default();
    if next.providers.is_some() {
        collect_provider_metadata(&mut before, backend.ok_or("K-brain 未连接")?)?;
    }
    if next.mcp.is_some() {
        before.mcp = Some(load_mcp(conn)?.unwrap_or_else(|| json!({"servers":[],"selected":[]})));
    }
    if next.agents.is_some() {
        before.agents = Some(load_agents(conn)?.unwrap_or_else(|| json!([])));
    }
    if next.model_failover.is_some() {
        before.model_failover = Some(load_model_failover(conn)?.unwrap_or_else(|| json!({})));
    }
    if next.system.is_some() {
        before.system = portable_system_subset(Some(load_system_with_defaults(conn, workdir)?));
    }
    Ok(before)
}

fn prepare_provider_merge(
    next: &mut BackupSnapshot,
    before: &BackupSnapshot,
) -> Result<Option<Value>, String> {
    let Some(old) = &before.providers else {
        return Ok(None);
    };
    remap_backup_providers(next, old);
    Ok(Some(plan_provider_update(next, old)?))
}

fn apply_backup_snapshot(
    conn: &mut Connection,
    backend: Option<&dyn BackupBackend>,
    snapshot: BackupSnapshot,
) -> Result<BackupApplyOutcome, String> {
    apply_backup_with(
        conn,
        backend,
        snapshot,
        &default_project_workdir()?,
        backup_current_config,
    )
}

fn apply_backup_with(
    conn: &mut Connection,
    backend: Option<&dyn BackupBackend>,
    mut snapshot: BackupSnapshot,
    workdir: &str,
    save_before: impl FnOnce(&BackupSnapshot) -> Result<String, String>,
) -> Result<BackupApplyOutcome, String> {
    preflight_backup(&snapshot)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "无法开启导入事务")?;
    let before = capture_before(&tx, &snapshot, backend, workdir)?;
    let update = prepare_provider_merge(&mut snapshot, &before)?;
    let path = save_before(&before)?;
    write_backup_local_domains(&tx, &snapshot, workdir)?;
    let system_only_patch = if snapshot.system.is_some()
        && snapshot.providers.is_none()
        && snapshot.mcp.is_none()
        && snapshot.agents.is_none()
        && snapshot.model_failover.is_none()
    {
        portable_system_subset(load_system(&tx)?)
    } else {
        None
    };
    if let Some(body) = &update {
        // One atomic merge at K-brain; no retry of a potentially committed PUT. A
        // second blind PUT cannot roll back hidden fields or safely delete new IDs.
        let backend = backend.ok_or("K-brain 未连接")?;
        if let Err(error) = backend.put("/v1/settings", body) {
            return Err(format!("服务商合并未能确认（{error}），本地 SQLite 未提交。请核对 K-brain 服务商；导入前元数据备份：{path}"));
        }
    }
    tx.commit().map_err(|_| if update.is_some(){format!("部分失败：K-brain 已合并服务商，但 SQLite 提交失败；请核对新增服务商。导入前元数据备份：{path}")}else{format!("SQLite 提交失败。导入前备份：{path}")})?;
    Ok(BackupApplyOutcome {
        applied: snapshot_domain_counts(&snapshot),
        backup_path: Some(path),
        system_only_patch,
    })
}
