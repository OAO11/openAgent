// 配置备份快照：采集 / 校验 / 应用。
//
// 备份采用分域 JSON，不执行外部 SQL。v3 从 K-brain 采集服务商身份、模型、
// 默认选择与可移植元数据，不读取或导出服务商凭据。导入按身份映射本机 id 后合并，
// 不删除本机服务商或旧 SQLite 迁移记录；新设备需单独配置凭据。
// MCP、全局提示词模板、modelFailover 和可移植 system 偏好沿用本地 SQLite。
// 文件未加密，旧域（如 MCP）可能包含敏感信息。STT 仅为兼容旧文件而解析。

/// 载体格式版本。manifest 结构本身变更时递增。
pub(crate) const BACKUP_PROTOCOL_VERSION: u32 = 1;
/// 配置域 schema 版本。各域 payload 结构不兼容演进时递增。
///
/// v2：移除 skills 域（只同步启用开关没有意义，技能本体在磁盘上）；
/// 新增 agents / modelFailover / stt 三域；system 域收窄为可移植偏好。
/// v3：服务商改为无凭据的 K-brain 元数据合并，新增 providerDefault；不再导出或应用 STT。
/// v1/v2 仍可解析；旧凭据覆盖请求须在写入前拒绝。
pub(crate) const BACKUP_SCHEMA_VERSION: u32 = 3;

/// system 域中随快照流转的可移植偏好。
///
/// 白名单之外的 system 键（workdir、workspaceProjects 及其衍生键、systemProxy）
/// 是设备本地态：绝对路径在另一台机器上多半不存在，代理配置是每台机器 /
/// 每个网络环境各自的。采集时过滤、应用时只覆盖这些键，其余保持本机原值。
const SYSTEM_PORTABLE_BACKUP_KEYS: &[&str] = &[
    SYSTEM_EXECUTION_MODE_KEY,
    SYSTEM_TOOL_POLICIES_KEY,
    SYSTEM_COMMAND_SAFETY_MODE_KEY,
    SYSTEM_BROWSER_AUTOMATION_MODE_KEY,
];

/// 导出文件中内联 manifest 的字段名。
const BACKUP_MANIFEST_FIELD: &str = "_manifest";
/// 导入文件大小上限，防止畸形/超大输入耗尽内存。
const BACKUP_MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// 本地备份保留份数。
const BACKUP_RETENTION: usize = 10;
const BACKUP_DIRNAME: &str = "backups";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub protocol_version: u32,
    pub schema_version: u32,
    pub snapshot_id: String,
    /// RFC3339 UTC 时间戳。
    pub created_at: String,
    pub device_name: String,
    pub app_version: String,
    /// 预留：首版恒为 "none"，后续引入端到端加密时改此字段而不破坏格式。
    #[serde(default = "default_backup_encryption")]
    pub encryption: String,
    /// 各域条目数，仅供 UI 展示摘要，不参与校验。
    #[serde(default)]
    pub domains: BackupDomainCounts,
}

fn default_backup_encryption() -> String {
    "none".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupDomainCounts {
    #[serde(default)]
    pub providers: usize,
    #[serde(default)]
    pub mcp: usize,
    #[serde(default)]
    pub system: usize,
    #[serde(default)]
    pub agents: usize,
    #[serde(default)]
    pub model_failover: usize,
    #[serde(default)]
    pub stt: usize,
}

/// 一份完整的配置快照。字段全部可选：某域为空表示导出侧没有该配置。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSnapshot {
    #[serde(default)]
    pub providers: Option<Value>,
    /// v3 default provider/model. Absent in legacy snapshots: preserve the local selection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_default: Option<BackupProviderDefault>,
    #[serde(default)]
    pub mcp: Option<Value>,
    /// 仅含 SYSTEM_PORTABLE_BACKUP_KEYS 白名单键。
    #[serde(default)]
    pub system: Option<Value>,
    /// 提示词模板数组，形状与 settings_save_agents payload 一致。
    #[serde(default)]
    pub agents: Option<Value>,
    /// 模型故障转移配置对象，按服务商类型分组。
    #[serde(default)]
    pub model_failover: Option<Value>,
    /// 仅兼容 v1/v2 文件；新快照不采集，恢复不写入、不计数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt: Option<Value>,
}

/// 导入预览：解析并校验成功但尚未写库，供确认对话框展示。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportPreview {
    pub path: String,
    pub digest: String,
    pub manifest: BackupManifest,
}

/// 导入/下载完成后的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupApplyOutcome {
    pub applied: BackupDomainCounts,
    /// 应用前生成的本地备份文件路径。
    pub backup_path: Option<String>,
    /// Only populated for system-only restores; never return other domains through IPC.
    pub system_only_patch: Option<Value>,
}

fn backup_dir() -> Result<PathBuf, String> {
    let dir = config_dir()?.join(BACKUP_DIRNAME);
    fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败：{e}"))?;
    Ok(dir)
}

fn backup_device_name() -> String {
    hostname_label().unwrap_or_else(|| "unknown-device".to_string())
}

fn hostname_label() -> Option<String> {
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// manifest 的 `createdAt`：RFC3339 UTC，固定 `Z` 后缀。
///
/// 用 chrono（已是直接依赖）而不是自己算日历，与 `services/memory/schema.rs`
/// 的既有做法一致。`to_rfc3339()` 会输出 `+00:00`，这里显式指定格式保持 `Z`。
fn rfc3339_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn count_domain(value: Option<&Value>) -> usize {
    match value {
        Some(Value::Array(items)) => items.len(),
        Some(Value::Object(map)) => map.len(),
        _ => 0,
    }
}

fn count_mcp_servers(value: Option<&Value>) -> usize {
    value
        .and_then(|mcp| mcp.get("servers"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0)
}

fn count_stt_providers(value: Option<&Value>) -> usize {
    value
        .and_then(|stt| stt.get("providers"))
        .and_then(Value::as_object)
        .map(Map::len)
        .unwrap_or(0)
}

pub(crate) fn snapshot_domain_counts(snapshot: &BackupSnapshot) -> BackupDomainCounts {
    BackupDomainCounts {
        providers: count_domain(snapshot.providers.as_ref()),
        mcp: count_mcp_servers(snapshot.mcp.as_ref()),
        system: count_domain(snapshot.system.as_ref()),
        agents: count_domain(snapshot.agents.as_ref()),
        model_failover: count_domain(snapshot.model_failover.as_ref()),
        stt: 0,
    }
}

pub(crate) fn build_backup_manifest(snapshot: &BackupSnapshot) -> BackupManifest {
    BackupManifest {
        protocol_version: BACKUP_PROTOCOL_VERSION,
        schema_version: BACKUP_SCHEMA_VERSION,
        snapshot_id: Uuid::new_v4().to_string(),
        created_at: rfc3339_now(),
        device_name: backup_device_name(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        encryption: default_backup_encryption(),
        domains: snapshot_domain_counts(snapshot),
    }
}

/// 从完整 system 配置中筛出可移植偏好；全部缺失时返回 None。
fn portable_system_subset(system: Option<Value>) -> Option<Value> {
    let map = match system {
        Some(Value::Object(map)) => map,
        _ => return None,
    };
    let portable: Map<String, Value> = map
        .into_iter()
        .filter(|(key, _)| SYSTEM_PORTABLE_BACKUP_KEYS.contains(&key.as_str()))
        .collect();
    if portable.is_empty() {
        None
    } else {
        Some(Value::Object(portable))
    }
}

fn collect_local_backup_domains(conn: &Connection) -> Result<BackupSnapshot, String> {
    Ok(BackupSnapshot {
        mcp: load_mcp(conn)?,
        agents: load_agents(conn)?,
        system: portable_system_subset(load_system(conn)?),
        model_failover: load_model_failover(conn)?,
        ..Default::default()
    })
}

/// 校验 manifest 的版本兼容性。高于当前支持的版本一律拒绝，
/// 避免把读不懂的数据当成「空配置」写入而静默清库。
pub(crate) fn validate_backup_manifest(manifest: &BackupManifest) -> Result<(), String> {
    if manifest.protocol_version > BACKUP_PROTOCOL_VERSION {
        return Err(format!(
            "备份文件格式版本 {} 高于当前支持的 {BACKUP_PROTOCOL_VERSION}，请升级应用后重试",
            manifest.protocol_version
        ));
    }
    if manifest.schema_version > BACKUP_SCHEMA_VERSION {
        return Err(format!(
            "备份文件配置版本 {} 高于当前支持的 {BACKUP_SCHEMA_VERSION}，请升级应用后重试",
            manifest.schema_version
        ));
    }
    if manifest.encryption != "none" {
        return Err(format!(
            "暂不支持的加密方式：{}",
            manifest.encryption
        ));
    }
    Ok(())
}

/// 结构校验：各域必须是预期的 JSON 形状，拒绝畸形输入。
pub(crate) fn validate_backup_snapshot(snapshot: &BackupSnapshot) -> Result<(), String> {
    if let Some(providers) = &snapshot.providers {
        if !providers.is_array() {
            return Err("备份内容 providers 必须是数组".to_string());
        }
    }
    if let Some(mcp) = &snapshot.mcp {
        let mcp = mcp
            .as_object()
            .ok_or_else(|| "备份内容 mcp 必须是对象".to_string())?;
        if let Some(servers) = mcp.get("servers") {
            if !servers.is_array() {
                return Err("备份内容 mcp.servers 必须是数组".to_string());
            }
        }
        if let Some(selected) = mcp.get("selected") {
            if !selected.is_array() {
                return Err("备份内容 mcp.selected 必须是数组".to_string());
            }
        }
    }
    if let Some(system) = &snapshot.system {
        if !system.is_object() {
            return Err("备份内容 system 必须是对象".to_string());
        }
    }
    if let Some(agents) = &snapshot.agents {
        if !agents.is_array() {
            return Err("备份内容 agents 必须是数组".to_string());
        }
    }
    if let Some(model_failover) = &snapshot.model_failover {
        if !model_failover.is_object() {
            return Err("备份内容 modelFailover 必须是对象".to_string());
        }
    }
    if let Some(stt) = &snapshot.stt {
        if !stt.is_object() {
            return Err("备份内容 stt 必须是对象".to_string());
        }
    }
    Ok(())
}

/// 序列化为导出文件内容：快照 + 内联 manifest，单文件自包含。
pub(crate) fn serialize_backup_document(
    snapshot: &BackupSnapshot,
    manifest: &BackupManifest,
) -> Result<String, String> {
    let mut document = match serde_json::to_value(snapshot)
        .map_err(|e| format!("序列化备份内容失败：{e}"))?
    {
        Value::Object(map) => map,
        _ => return Err("序列化备份内容失败：预期对象".to_string()),
    };
    document.insert(
        BACKUP_MANIFEST_FIELD.to_string(),
        serde_json::to_value(manifest).map_err(|e| format!("序列化备份元信息失败：{e}"))?,
    );
    serde_json::to_string_pretty(&Value::Object(document))
        .map_err(|e| format!("序列化备份文件失败：{e}"))
}

/// 解析导出文件内容，返回 (快照, manifest)。已完成版本与结构校验。
///
/// v1 文件中的 skills 字段在反序列化时被 serde 忽略。
pub(crate) fn parse_backup_document(raw: &str) -> Result<(BackupSnapshot, BackupManifest), String> {
    let mut document = expect_object(
        parse_json(raw, "备份文件")?,
        "备份文件",
    )?;
    let manifest_value = document
        .remove(BACKUP_MANIFEST_FIELD)
        .ok_or_else(|| "备份文件缺少元信息，可能不是 LiveAgent 导出的配置".to_string())?;
    let manifest = serde_json::from_value::<BackupManifest>(manifest_value)
        .map_err(|e| format!("解析备份元信息失败：{e}"))?;
    validate_backup_manifest(&manifest)?;

    let snapshot = serde_json::from_value::<BackupSnapshot>(Value::Object(document))
        .map_err(|e| format!("解析备份内容失败：{e}"))?;
    validate_backup_snapshot(&snapshot)?;
    let mut manifest = manifest;
    manifest.domains = snapshot_domain_counts(&snapshot);
    Ok((snapshot, manifest))
}

/// 读取备份文件，带大小上限（不可信输入）。
pub(crate) fn read_backup_file(path: &Path) -> Result<String, String> {
    let metadata = fs::metadata(path).map_err(|e| format!("读取备份文件失败：{e}"))?;
    if metadata.len() > BACKUP_MAX_FILE_BYTES {
        return Err(format!(
            "备份文件过大（{} 字节），上限为 {BACKUP_MAX_FILE_BYTES} 字节",
            metadata.len()
        ));
    }
    fs::read_to_string(path).map_err(|e| format!("读取备份文件失败：{e}"))
}

/// 应用前把当前配置备份到 ~/.liveagent/backups/，保留最近 BACKUP_RETENTION 份。
fn write_backup_document(path: &Path, snapshot: &BackupSnapshot) -> Result<(), String> {
    use std::io::Write;
    let document = serialize_backup_document(snapshot, &build_backup_manifest(snapshot))?;
    if document.len() as u64 > BACKUP_MAX_FILE_BYTES { return Err("备份超过导入大小上限".into()); }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("无效备份路径")?).map_err(|_| "不能创建备份文件")?;
    file.write_all(document.as_bytes()).and_then(|_| file.as_file().sync_all()).map_err(|_| "写入备份文件失败")?;
    file.persist(path).map_err(|_| "无法替换备份文件")?;
    Ok(())
}

fn backup_current_config(snapshot: &BackupSnapshot) -> Result<String, String> {
    let dir = backup_dir()?;
    let path = dir.join(format!("config-{}-{}.json", now_ms(), Uuid::new_v4()));
    write_backup_document(&path, snapshot)?;
    prune_backups(&dir)?;
    Ok(path.to_string_lossy().into_owned())
}

fn prune_backups(dir: &Path) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("读取备份目录失败：{e}"))?;
    let mut files: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("config-") && name.ends_with(".json"))
        })
        .collect();
    if files.len() <= BACKUP_RETENTION {
        return Ok(());
    }
    // 文件名内嵌毫秒时间戳，字典序即时间序。
    files.sort();
    for path in files.iter().take(files.len() - BACKUP_RETENTION) {
        // 清理失败不应阻断主流程。
        let _ = fs::remove_file(path);
    }
    Ok(())
}

/// 把快照中的可移植 system 键叠加到本机现有 system 配置上。
///
/// 不能直接拿快照 system 调 save_system —— 后者按固定白名单 DELETE 整表重建，
/// 缺失的键会被填成默认值，本机的 workdir / 工作区 / 代理会被默认值顶掉。
/// 只叠加白名单键还顺带过滤了 v1 备份里混入的设备本地键。
fn merge_portable_system(conn: &Connection, snapshot_system: &Value) -> Result<Value, String> {
    let mut merged = match load_system(conn)? {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    if let Some(snapshot_map) = snapshot_system.as_object() {
        for key in SYSTEM_PORTABLE_BACKUP_KEYS {
            if let Some(value) = snapshot_map.get(*key) {
                merged.insert((*key).to_string(), value.clone());
            }
        }
    }
    Ok(Value::Object(merged))
}

/// 读取 provider 对象的字符串字段（trim 后）；缺失或非字符串按空串处理。
fn provider_string_field(provider: &Value, key: &str) -> String {
    provider
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

/// baseUrl 归一化：去首尾空白与尾部斜杠。两台设备手填同一端点时最常见的
/// 分歧就是结尾多一个 `/`；host 大小写等更激进的归一不做 —— 配对错了会把
/// 本机引用续到另一个账号上，宁可少配也不错配。
fn normalized_provider_base_url(provider: &Value) -> String {
    provider_string_field(provider, "baseUrl")
        .trim_end_matches('/')
        .to_string()
}

/// provider 身份指纹，用于跨设备识别「同一个服务商配置」。
struct ProviderIdentity {
    id: String,
    vendor: String,
    base_url: String,
    name: String,
}

fn provider_identities(providers: &[Value]) -> Vec<ProviderIdentity> {
    providers
        .iter()
        .filter_map(|provider| {
            let id = provider_string_field(provider, "id");
            if id.is_empty() {
                return None;
            }
            Some(ProviderIdentity {
                id,
                vendor: provider_string_field(provider, "type"),
                base_url: normalized_provider_base_url(provider),
                name: provider_string_field(provider, "name"),
            })
        })
        .collect()
}

/// 在未消耗的两侧候选中按 key 配对：某个 key 在两侧各恰好出现一次时才认定
/// 为同一 provider。出现多个候选（同端点多账号）时无法分辨哪个对哪个，
/// 跳过不配 —— 退回「保留源 id」的旧行为，引用失效但不会张冠李戴。
fn match_unique_identity<K: std::hash::Hash + Eq>(
    incoming: &[ProviderIdentity],
    incoming_taken: &mut [bool],
    local: &[ProviderIdentity],
    local_taken: &mut [bool],
    id_map: &mut HashMap<String, String>,
    key_of: impl Fn(&ProviderIdentity) -> Option<K>,
) {
    let mut incoming_counts: HashMap<K, usize> = HashMap::new();
    for (index, identity) in incoming.iter().enumerate() {
        if incoming_taken[index] {
            continue;
        }
        if let Some(key) = key_of(identity) {
            *incoming_counts.entry(key).or_default() += 1;
        }
    }
    // key → (未消耗候选数, 最后一个候选下标)；仅当数量为 1 时下标才有意义。
    let mut local_slots: HashMap<K, (usize, usize)> = HashMap::new();
    for (index, identity) in local.iter().enumerate() {
        if local_taken[index] {
            continue;
        }
        if let Some(key) = key_of(identity) {
            let slot = local_slots.entry(key).or_insert((0, index));
            slot.0 += 1;
            slot.1 = index;
        }
    }
    // 按 incoming 原始顺序应用配对，结果与 HashMap 迭代顺序无关。
    for (index, identity) in incoming.iter().enumerate() {
        if incoming_taken[index] {
            continue;
        }
        let Some(key) = key_of(identity) else {
            continue;
        };
        if incoming_counts.get(&key) != Some(&1) {
            continue;
        }
        let Some(&(count, local_index)) = local_slots.get(&key) else {
            continue;
        };
        if count != 1 || local_taken[local_index] {
            continue;
        }
        incoming_taken[index] = true;
        local_taken[local_index] = true;
        if identity.id != local[local_index].id {
            id_map.insert(identity.id.clone(), local[local_index].id.clone());
        }
    }
}

/// 备份里的 provider id 是源设备随机生成的 UUID；本机聊天会话、默认模型、
/// 记忆整理、定时任务引用的是本机 UUID。整域覆盖时若原样写入源 id，这些
/// 引用会整体失配（前端规范化时被静默清空，用户得逐处重选模型）。导入前
/// 把「同一身份」的备份 provider 改写回本机 id，引用即可无感存续。
///
/// 三级配对，逐级放宽且互斥（配对成功即从两侧候选中剔除）：
/// 1. id 相同 —— 内置槽位（builtin-*）、同源导入派生 id、以及已同步过一次
///    的设备（上次导入后双方 id 已对齐）；
/// 2. type + baseUrl + name 全同，两侧唯一；
/// 3. type + baseUrl 相同，两侧唯一（覆盖仅改过显示名的场景）。
///
/// 2/3 级要求 type 非空且候选唯一，猜不准时宁可保留源 id。
///
/// 返回 源 id → 本机 id，仅含两者不同的条目。
fn build_provider_id_map(incoming: &[Value], local: &[Value]) -> HashMap<String, String> {
    let incoming = provider_identities(incoming);
    let local = provider_identities(local);
    let mut incoming_taken = vec![false; incoming.len()];
    let mut local_taken = vec![false; local.len()];

    // 第 1 级：id 直接相同，无需改写，只把两侧候选标记为已消耗。
    let local_index_by_id: HashMap<&str, usize> = local
        .iter()
        .enumerate()
        .map(|(index, identity)| (identity.id.as_str(), index))
        .collect();
    for (index, identity) in incoming.iter().enumerate() {
        if let Some(&local_index) = local_index_by_id.get(identity.id.as_str()) {
            if !local_taken[local_index] {
                incoming_taken[index] = true;
                local_taken[local_index] = true;
            }
        }
    }

    let mut id_map = HashMap::new();
    match_unique_identity(
        &incoming,
        &mut incoming_taken,
        &local,
        &mut local_taken,
        &mut id_map,
        |identity| {
            (!identity.vendor.is_empty()).then(|| {
                (
                    identity.vendor.clone(),
                    identity.base_url.clone(),
                    identity.name.clone(),
                )
            })
        },
    );
    match_unique_identity(
        &incoming,
        &mut incoming_taken,
        &local,
        &mut local_taken,
        &mut id_map,
        |identity| {
            (!identity.vendor.is_empty())
                .then(|| (identity.vendor.clone(), identity.base_url.clone()))
        },
    );
    id_map
}

/// 把 id 映射应用到快照：providers[].id 与 modelFailover.*.queue[] 必须一起
/// 改写，否则 failover 队列指向不存在的 provider，规范化时会被静默丢弃。
/// queue 兼容两种历史形状：字符串 id 与旧版 { customProviderId, model } 对象。
fn rewrite_snapshot_provider_ids(snapshot: &mut BackupSnapshot, id_map: &HashMap<String, String>) {
    if id_map.is_empty() {
        return;
    }
    if let Some(selection) = &mut snapshot.provider_default {
        if let Some(id) = id_map.get(&selection.provider) { selection.provider = id.clone(); }
    }
    if let Some(Value::Array(providers)) = snapshot.providers.as_mut() {
        for provider in providers.iter_mut() {
            let Some(object) = provider.as_object_mut() else {
                continue;
            };
            let Some(source_id) = object.get("id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(local_id) = id_map.get(source_id.trim()) {
                object.insert("id".to_string(), Value::String(local_id.clone()));
                if let Some(models) = object.get_mut("models").and_then(Value::as_array_mut) {
                    for model in models { if model.get("provider").is_some() { model["provider"] = json!(local_id); } }
                }
            }
        }
    }
    if let Some(Value::Array(providers)) = snapshot.providers.as_mut() {
        for provider in providers {
            if let Some(queue) = provider.pointer_mut("/retryPolicy/failover/queue").and_then(Value::as_array_mut) {
                for entry in queue { if let Some(id) = entry.as_str().and_then(|id| id_map.get(id)) { *entry = json!(id); } }
            }
        }
    }
    if let Some(Value::Object(failover)) = snapshot.model_failover.as_mut() {
        for settings in failover.values_mut() {
            let Some(queue) = settings.get_mut("queue").and_then(Value::as_array_mut) else {
                continue;
            };
            for entry in queue.iter_mut() {
                match entry {
                    Value::String(source_id) => {
                        if let Some(local_id) = id_map.get(source_id.trim()) {
                            *source_id = local_id.clone();
                        }
                    }
                    Value::Object(object) => {
                        let Some(source_id) =
                            object.get("customProviderId").and_then(Value::as_str)
                        else {
                            continue;
                        };
                        if let Some(local_id) = id_map.get(source_id.trim()) {
                            object.insert(
                                "customProviderId".to_string(),
                                Value::String(local_id.clone()),
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}
