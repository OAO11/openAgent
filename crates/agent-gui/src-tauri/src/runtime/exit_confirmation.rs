use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
pub(crate) struct ExitConfirmation {
    pending: AtomicBool,
}

struct PendingConfirmation<'a>(&'a AtomicBool);

impl Drop for PendingConfirmation<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl ExitConfirmation {
    pub(crate) async fn request<F, C>(
        &self,
        confirm: impl FnOnce() -> F,
        close_terminals: impl FnOnce() -> C,
        exit: impl FnOnce(),
    ) -> Result<bool, String>
    where
        F: Future<Output = bool>,
        C: Future<Output = Result<(), String>>,
    {
        if self
            .pending
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Ok(false);
        }
        let _pending = PendingConfirmation(&self.pending);
        if !confirm().await {
            return Ok(false);
        }
        close_terminals().await?;
        exit();
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn native_confirmation_exits_without_any_frontend_reply() {
        let state = ExitConfirmation::default();
        let closed = AtomicBool::new(false);
        let exited = AtomicBool::new(false);
        assert!(state
            .request(
                || async { true },
                || async {
                    closed.store(true, Ordering::SeqCst);
                    Ok(())
                },
                || {
                    assert!(closed.load(Ordering::SeqCst));
                    exited.store(true, Ordering::SeqCst);
                }
            )
            .await
            .unwrap());
        assert!(exited.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn cancel_keeps_terminals_and_allows_another_request() {
        let state = ExitConfirmation::default();
        assert!(!state
            .request(
                || async { false },
                || async { panic!("must not close") },
                || panic!("must not exit")
            )
            .await
            .unwrap());
        assert!(state
            .request(|| async { true }, || async { Ok(()) }, || {})
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn repeated_exit_requests_open_only_one_dialog() {
        let state = Arc::new(ExitConfirmation::default());
        let pending = state.clone();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (finish, finished) = tokio::sync::oneshot::channel();
        let first = tokio::spawn(async move {
            pending
                .request(
                    || async {
                        started.send(()).unwrap();
                        finished.await.unwrap()
                    },
                    || async { Ok(()) },
                    || {},
                )
                .await
        });
        ready.await.unwrap();
        assert!(!state
            .request(
                || async { panic!("duplicate dialog") },
                || async { panic!("duplicate close") },
                || panic!("duplicate exit")
            )
            .await
            .unwrap());
        finish.send(false).unwrap();
        assert!(!first.await.unwrap().unwrap());
        assert!(state
            .request(|| async { true }, || async { Ok(()) }, || {})
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn close_failure_does_not_exit_and_does_not_latch_confirmation() {
        let state = ExitConfirmation::default();
        assert!(state
            .request(
                || async { true },
                || async { Err("close failed".into()) },
                || panic!("must not exit")
            )
            .await
            .is_err());
        assert!(state
            .request(|| async { true }, || async { Ok(()) }, || {})
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn aborted_confirmation_releases_pending_state() {
        let state = Arc::new(ExitConfirmation::default());
        let pending = state.clone();
        let (started, ready) = tokio::sync::oneshot::channel();
        let request = tokio::spawn(async move {
            pending
                .request(
                    || async {
                        started.send(()).unwrap();
                        std::future::pending::<bool>().await
                    },
                    || async { Ok(()) },
                    || {},
                )
                .await
        });
        ready.await.unwrap();
        request.abort();
        let _ = request.await;
        assert!(state
            .request(|| async { true }, || async { Ok(()) }, || {})
            .await
            .unwrap());
    }
}
