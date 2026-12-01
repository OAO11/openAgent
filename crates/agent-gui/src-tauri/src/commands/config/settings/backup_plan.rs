fn nonempty_backup_field(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Object(o) => !o.is_empty(),
        Value::Array(a) => !a.is_empty(),
        _ => true,
    }
}
fn check_provider_import(p: &Value) -> Result<(), String> {
    if ["apiKey", "key", "clearApiKey", "customHeaders"]
        .iter()
        .any(|k| nonempty_backup_field(&p[*k]))
        || ["apiKey", "accessToken", "secretAccessKey"]
            .iter()
            .any(|k| nonempty_backup_field(&p["usageQuery"][*k]))
    {
        return Err("备份含服务商凭据或凭据覆盖指令。请移除这些字段，并在本机单独配置凭据".into());
    }
    portable_provider(p).map(|_| ())
}

fn plan_provider_update(target: &BackupSnapshot, previous: &Value) -> Result<Value, String> {
    let mut providers = Vec::new();
    for p in target
        .providers
        .as_ref()
        .and_then(Value::as_array)
        .ok_or("缺少服务商域")?
    {
        let mut out = portable_provider(p)?;
        let obj = out.as_object_mut().ok_or("服务商记录无效")?;
        obj.remove("apiKeyConfigured");
        providers.push(out);
    }

    for old in previous.as_array().ok_or("本机服务商列表无效")? {
        let Some(next) = providers.iter_mut().find(|p| p["id"] == old["id"]) else {
            continue; // Merge: unrelated providers and their credentials remain untouched.
        };
        for k in [
            "type",
            "api",
            "baseUrl",
            "isFullUrl",
            "modelsUrl",
            "requestFormat",
            "useSystemProxy",
        ] {
            // K-brain derives API from type/requestFormat on PUT. Be conservative for legacy
            // records which don't encode the live protocol explicitly.
            let fallback = if matches!(k, "isFullUrl" | "useSystemProxy") {
                json!(false)
            } else {
                json!("")
            };
            if next.get(k).unwrap_or(&fallback) != old.get(k).unwrap_or(&fallback) {
                return Err(
                    "不能更改本机服务商的端点、协议或代理并沿用其凭据；请在设置页手动处理".into(),
                );
            }
            // Preserve existing transport identity even if another settings client changes it
            // between preflight and PUT. Only send binding fields for new providers.
            next.as_object_mut().unwrap().remove(k);
        }
    }
    let mut body = json!({"providers":providers});
    if let Some(default) = &target.provider_default {
        body["defaultProvider"] = json!(default.provider);
        body["defaultModel"] = json!(default.model);
    }
    Ok(body)
}
