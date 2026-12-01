#[cfg(test)]
mod backup_contract_tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[derive(Default)]
    struct Backend {
        gets: Cell<u32>,
        puts: RefCell<Vec<Value>>,
        reject: bool,
    }
    impl BackupBackend for Backend {
        fn get(&self, path: &str) -> Result<Value, String> {
            assert_eq!(path, "/v1/settings");
            self.gets.set(self.gets.get() + 1);
            Ok(
                json!({"defaultProvider":"p","defaultModel":"m","providers":[{"id":"p","type":"codex","api":"openai-responses","baseUrl":"https://fixture.invalid","models":[{"id":"m","imageModel":false}],"apiKeyConfigured":true,"customHeaders":[{"key":"X-Test","value":"fixture-sensitive"}],"usageQuery":{"script":"fixture-sensitive"}}]}),
            )
        }
        fn put(&self, path: &str, body: &Value) -> Result<(), String> {
            assert_eq!(path, "/v1/settings");
            self.puts.borrow_mut().push(body.clone());
            if self.reject {
                Err("K-brain 通信中断".into())
            } else {
                Ok(())
            }
        }
    }
    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        initialize_schema(&db).unwrap();
        db
    }
    fn input() -> BackupSnapshot {
        BackupSnapshot {
            providers: Some(json!([{"id":"new","type":"codex","models":["legacy-model"]}])),
            agents: Some(json!([{"id":"a","name":"A","prompt":"New"}])),
            ..Default::default()
        }
    }

    #[test]
    fn export_uses_authority_and_omits_unportable_fields() {
        let mut conn = db();
        save_providers(&mut conn, json!([{"id":"stale","apiKey":"legacy-fixture"}])).unwrap();
        let mut s = collect_local_backup_domains(&conn).unwrap();
        collect_provider_metadata(&mut s, &Backend::default()).unwrap();
        let doc = serialize_backup_document(&s, &build_backup_manifest(&s)).unwrap();
        assert_eq!(s.providers.unwrap()[0]["id"], "p");
        assert!(!doc.contains("fixture-sensitive") && !doc.contains("legacy-fixture"));
    }
    #[test]
    fn merge_legacy_models_without_credentials_or_deletion() {
        let s = input();
        preflight_backup(&s).unwrap();
        let update = plan_provider_update(&s, &json!([{"id":"other"}])).unwrap();
        assert_eq!(
            update,
            json!({"providers":[{"id":"new","type":"codex","models":[{"id":"legacy-model"}]}]})
        );
    }
    #[test]
    fn unsafe_legacy_import_and_endpoint_change_are_refused() {
        let mut s = input();
        s.providers.as_mut().unwrap()[0]["apiKey"] = json!("fixture-sensitive");
        let err = preflight_backup(&s).unwrap_err();
        assert!(!err.contains("fixture-sensitive"));
        assert!(plan_provider_update(
            &input(),
            &json!([{"id":"new","type":"codex","baseUrl":"https://other.invalid"}])
        )
        .is_err());
    }
    #[test]
    fn invalid_later_domain_never_calls_backend() {
        let mut conn = db();
        let b = Backend::default();
        let mut s = input();
        s.agents = Some(json!([{"id":"a"}]));
        assert!(
            apply_backup_with(&mut conn, Some(&b), s, "/fixture", |_| panic!(
                "must not save"
            ))
            .is_err()
        );
        assert_eq!(b.gets.get(), 0);
        assert!(b.puts.borrow().is_empty());
    }
    // File-writing tests use an injected backup sink, never an actual app data directory.
    #[test]
    fn failed_remote_merge_rolls_back_local_rows() {
        let mut conn = db();
        let b = Backend {
            reject: true,
            ..Default::default()
        };
        let err = apply_backup_with(&mut conn, Some(&b), input(), "/fixture", |_| {
            Ok("fixture-backup".into())
        })
        .unwrap_err();
        assert!(err.contains("未提交") && err.contains("fixture-backup"));
        assert_eq!(b.puts.borrow().len(), 1);
        assert!(load_agents(&conn).unwrap().is_none());
    }
    #[test]
    fn local_only_import_never_reads_providers() {
        let mut conn = db();
        let b = Backend::default();
        let s = BackupSnapshot {
            system: Some(json!({"executionMode":"tools"})),
            ..Default::default()
        };
        apply_backup_with(&mut conn, Some(&b), s, "/fixture", |old| {
            assert!(old.providers.is_none() && old.agents.is_none() && old.mcp.is_none());
            Ok("fixture-backup".into())
        })
        .unwrap();
        assert_eq!(b.gets.get(), 0);
        assert!(b.puts.borrow().is_empty());
    }
    #[test]
    fn deferred_sqlite_commit_failure_is_reported_after_remote_success() {
        let mut conn = db();
        conn.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER bad AFTER INSERT ON agent_prompt_templates BEGIN INSERT INTO child VALUES(123); END;").unwrap();
        let b = Backend::default();
        let err = apply_backup_with(&mut conn, Some(&b), input(), "/fixture", |_| {
            Ok("fixture-backup".into())
        })
        .unwrap_err();
        assert!(err.contains("部分失败") && err.contains("fixture-backup"));
        assert!(load_agents(&conn).unwrap().is_none());
        assert_eq!(b.puts.borrow().len(), 1);
    }
}
