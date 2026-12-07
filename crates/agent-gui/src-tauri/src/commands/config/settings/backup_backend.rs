use crate::services::kbrain_backend::{KBrainBackendConnection, KBrainBackendState};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BackupProviderDefault {
    provider: String,
    model: String,
}

trait BackupBackend {
    fn get(&self, path: &str) -> Result<Value, String>;
    fn put(&self, path: &str, body: &Value) -> Result<(), String>;
}
struct NativeBackupBackend {
    connection: KBrainBackendConnection,
    client: reqwest::blocking::Client,
}
impl NativeBackupBackend {
    fn new(state: &KBrainBackendState) -> Result<Self, String> {
        let connection = state
            .running_connection()
            .ok_or("K-brain 未连接，不能读取或恢复权威配置")?;
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| "无法连接 K-brain")?;
        Ok(Self { connection, client })
    }
    fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::blocking::Response, String> {
        let request = self
            .client
            .request(
                method,
                format!("{}{path}", self.connection.base_url.trim_end_matches('/')),
            )
            .bearer_auth(&self.connection.token);
        let response = if let Some(body) = body {
            request.json(body)
        } else {
            request
        }
        .send()
        .map_err(|_| "K-brain 通信中断")?;
        if !response.status().is_success() {
            return Err(format!(
                "K-brain 拒绝请求（HTTP {}）",
                response.status().as_u16()
            ));
        }
        Ok(response)
    }
}
impl BackupBackend for NativeBackupBackend {
    fn get(&self, path: &str) -> Result<Value, String> {
        self.request(reqwest::Method::GET, path, None)?
            .json()
            .map_err(|_| "K-brain 设置响应无效".into())
    }
    fn put(&self, path: &str, body: &Value) -> Result<(), String> {
        self.request(reqwest::Method::PUT, path, Some(body))
            .map(|_| ())
    }
}

fn backup_fields(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&k| value.get(k).map(|v| (k.into(), v.clone())))
            .collect(),
    )
}

// Positive list shared by GET projection and PUT. Never forward credential update
// switches, custom headers, usageQuery, untyped metadata or UI-only legacy fields.
fn portable_provider(p: &Value) -> Result<Value, String> {
    let mut out = backup_fields(
        p,
        &[
            "id",
            "name",
            "type",
            "api",
            "baseUrl",
            "isFullUrl",
            "modelsUrl",
            "enabled",
            "modelOrder",
            "activeModels",
            "requestFormat",
            "reasoning",
            "promptCachingEnabled",
            "promptCacheHintMode",
            "promptCacheRetention",
            "nativeWebSearchEnabled",
            "useSystemProxy",
            "maxConcurrentRequests",
            "cacheSessionAffinity",
            "cacheControlFormat",
            "apiKeyConfigured",
        ],
    );
    if let Some(models) = p.get("models") {
        out["models"] = Value::Array(
            models
                .as_array()
                .ok_or("服务商模型列表无效")?
                .iter()
                .map(|m| {
                    if let Some(id) = m.as_str() {
                        json!({"id":id})
                    } else {
                        backup_fields(
                            m,
                            &[
                                "id",
                                "name",
                                "displayName",
                                "ownedBy",
                                "limitsSource",
                                "contextWindow",
                                "maxOutputTokens",
                                "maxOutputToken",
                                "outputModalities",
                                "imageAdapter",
                                "inputModalities",
                                "vision",
                                "supports1M",
                            ],
                        )
                    }
                })
                .collect(),
        );
    }
    if let Some(policy) = p.get("retryPolicy").filter(|p| p.is_object()) {
        let mut retry = backup_fields(policy, &["mode", "maxRetries"]);
        if let Some(f) = policy.get("failover") {
            retry["failover"] = backup_fields(
                f,
                &[
                    "enabled",
                    "queue",
                    "maxSwitches",
                    "failureThreshold",
                    "cooldownSeconds",
                ],
            );
        }
        out["retryPolicy"] = retry;
    }
    for key in ["baseUrl", "modelsUrl"] {
        validate_public_endpoint(&out[key])?;
    }
    Ok(out)
}
fn validate_public_endpoint(v: &Value) -> Result<(), String> {
    if v.is_null() || v.as_str() == Some("") {
        return Ok(());
    }
    let url = reqwest::Url::parse(v.as_str().ok_or("端点类型无效")?).map_err(|_| "端点地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("不导入或导出可能包含凭据的端点地址".into());
    }
    Ok(())
}

fn collect_provider_metadata(
    snapshot: &mut BackupSnapshot,
    backend: &dyn BackupBackend,
) -> Result<(), String> {
    let settings = backend.get("/v1/settings")?;
    let providers = settings["providers"]
        .as_array()
        .ok_or("K-brain 缺少服务商列表")?
        .iter()
        .map(portable_provider)
        .collect::<Result<Vec<_>, _>>()?;
    snapshot.providers = Some(Value::Array(providers));
    snapshot.provider_default = Some(BackupProviderDefault {
        provider: settings["defaultProvider"]
            .as_str()
            .ok_or("K-brain 缺少默认服务商字段")?
            .into(),
        model: settings["defaultModel"]
            .as_str()
            .ok_or("K-brain 缺少默认模型字段")?
            .into(),
    });
    Ok(())
}
