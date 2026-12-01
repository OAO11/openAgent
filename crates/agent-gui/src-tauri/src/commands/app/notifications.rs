use crate::services::planning::notification;

/// Shows a system notification for a chat run; clicking it opens the conversation.
#[tauri::command]
pub async fn chat_notification_deliver(
    app: tauri::AppHandle,
    conversation_id: String,
    title: String,
    body: String,
) -> Result<(), String> {
    notification::deliver(
        &app,
        notification::chat_notification_id(&conversation_id),
        title,
        body,
        true,
    )
    .await
}

#[cfg(test)]
mod tests {
    use crate::services::planning::notification::{
        chat_notification_id, conversation_id_from_notification_id,
    };

    #[test]
    fn chat_notification_id_round_trips_conversation_id() {
        let id = chat_notification_id("conv:with:colons");
        assert_eq!(
            conversation_id_from_notification_id(&id),
            Some("conv:with:colons")
        );
        assert_eq!(
            conversation_id_from_notification_id("planning-test-1"),
            None
        );
        assert_eq!(conversation_id_from_notification_id("chat-run::x"), None);
    }
}
