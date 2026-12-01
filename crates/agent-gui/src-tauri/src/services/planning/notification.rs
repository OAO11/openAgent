use std::sync::OnceLock;

/// Request identifiers for chat-run notifications carry the conversation id.
const CHAT_NOTIFICATION_ID_PREFIX: &str = "chat-run:";

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Keeps a handle so the notification delegate can route clicks back to the app.
pub fn install(app: &tauri::AppHandle) {
    let _ = APP.set(app.clone());
}

pub fn chat_notification_id(conversation_id: &str) -> String {
    format!(
        "{CHAT_NOTIFICATION_ID_PREFIX}{conversation_id}:{}",
        uuid::Uuid::new_v4()
    )
}

/// Extracts the conversation id from a chat-run notification identifier.
pub fn conversation_id_from_notification_id(id: &str) -> Option<&str> {
    let rest = id.strip_prefix(CHAT_NOTIFICATION_ID_PREFIX)?;
    let (conversation_id, _nonce) = rest.rsplit_once(':')?;
    (!conversation_id.is_empty()).then_some(conversation_id)
}

#[allow(dead_code)]
fn activate_from_notification(id: &str) {
    let Some(app) = APP.get() else { return };
    let Some(conversation_id) = conversation_id_from_notification_id(id) else {
        return;
    };
    use tauri::Emitter;
    let _ = crate::show_main_window(app);
    // Same action the tray menu uses to open a conversation.
    let _ = app.emit(
        "app:action",
        serde_json::json!({ "action": "open-conversation", "id": conversation_id }),
    );
}

pub fn disabled() -> bool {
    std::env::var("LIVEAGENT_DISABLE_NOTIFICATIONS").as_deref() == Ok("1")
}

pub async fn deliver(
    app: &tauri::AppHandle,
    id: String,
    title: String,
    body: String,
    request_permission: bool,
) -> Result<(), String> {
    if disabled() {
        return Err("Notifications are disabled for this process".into());
    }
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = (id, request_permission);
        app.notification()
            .builder()
            .title(title)
            .body(body)
            .show()
            .map_err(|e| e.to_string())
    }
}
