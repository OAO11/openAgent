use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{tungstenite::protocol::Role, tungstenite::Message, WebSocketStream};

async fn mock_session() -> (PageSession, WebSocketStream<tokio::io::DuplexStream>) {
    let (client, server) = tokio::io::duplex(4096);
    let connection = CdpConnection::from_stream(
        WebSocketStream::from_raw_socket(client, Role::Client, None).await,
    );
    let mut server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    let page = PageSession {
        connection,
        target_id: "tab".into(),
        session_id: "ours".into(),
        ref_to_backend_node: HashMap::new(),
    };
    (page, server)
}

#[tokio::test]
async fn same_document_back_waits_for_target_id_without_a_load_event() {
    let (mut page, mut server) = mock_session().await;
    let history =
        |idx| json!({"currentIndex":idx,"entries":[{"id":7,"url":"same"},{"id":9,"url":"same"}]});
    let respond = async {
        for (method, result) in [
            ("Page.getNavigationHistory", history(1)),
            ("Page.navigateToHistoryEntry", json!({})),
            ("Page.getNavigationHistory", history(1)),
            ("Page.getNavigationHistory", history(0)),
            ("Runtime.evaluate", json!({"result":{"value":"complete"}})),
        ] {
            let frame = server.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(request["method"], method);
            if method == "Page.navigateToHistoryEntry" {
                assert_eq!(request["params"]["entryId"], 7);
            }
            let reply = json!({"id":request["id"], "result":result});
            server
                .send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        let (back, ()) = tokio::join!(page.back(Duration::from_secs(5)), respond);
        back.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn exit_release_returns_even_without_an_extension_ack() {
    let (page, mut server) = mock_session().await;
    let cleanup = tokio::task::spawn_blocking(move || {
        super::super::bridge::ExtensionBridge::release_targets_on_exit(
            page.connection,
            Duration::from_millis(100),
        );
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        let frame = server.next().await.unwrap().unwrap();
        let request: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "LiveAgent.releaseTargets");
        assert!(request.get("sessionId").is_none());
        cleanup.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn target_alive_requires_our_flattened_session_even_if_target_still_exists() {
    let (page, mut server) = mock_session().await;
    for attached in [true, false] {
        let respond = async {
            let frame = server.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            let info = json!({"targetId": "tab", "type": "page", "attached": true});
            let mut reply = match request["method"].as_str() {
                // Another debugger can keep this true after our own session ends.
                Some("Target.getTargets") => json!({"result": {"targetInfos": [info]}}),
                Some("Target.getTargetInfo") => {
                    assert_eq!(request["sessionId"], "ours");
                    if attached {
                        json!({"result": {"targetInfo": info}})
                    } else {
                        json!({"error": {"message": "Session with given id not found"}})
                    }
                }
                other => panic!("unexpected probe: {other:?}"),
            };
            reply["id"] = request["id"].clone();
            server
                .send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
        };
        let (alive, ()) = tokio::join!(page.target_alive(), respond);
        assert!(page.is_connected());
        assert_eq!(alive, attached);
    }
}
