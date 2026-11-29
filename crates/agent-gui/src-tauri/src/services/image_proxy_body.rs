use std::convert::Infallible;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::body::Bytes;
use futures_util::Stream;
use tokio::sync::OwnedSemaphorePermit;

#[derive(Debug)]
pub(super) enum ImageBodyError {
    TooLarge,
    Read(reqwest::Error),
}

pub(super) async fn read_image_bytes(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, ImageBodyError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(ImageBodyError::Read)? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err(ImageBodyError::TooLarge);
        }
        let required = bytes.len() + chunk.len();
        if required > bytes.capacity() {
            let capacity = required.max(bytes.capacity().saturating_mul(2)).min(limit);
            bytes.reserve_exact(capacity - bytes.len());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(super) struct ImageResponseBody {
    bytes: Option<Bytes>,
    // Keep the slot until the downstream body is consumed or dropped.
    _permit: OwnedSemaphorePermit,
}

impl ImageResponseBody {
    pub(super) fn new(bytes: Vec<u8>, permit: OwnedSemaphorePermit) -> Self {
        Self {
            bytes: Some(Bytes::from(bytes)),
            _permit: permit,
        }
    }
}

impl Stream for ImageResponseBody {
    type Item = Result<Bytes, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Poll::Ready(self.bytes.take().map(Ok))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;

    async fn response(chunks: &'static [u8]) -> (reqwest::Response, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: image/png\r\n\r\n").await.unwrap();
            socket.write_all(chunks).await.unwrap();
            std::future::pending::<()>().await;
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{address}/image"))
            .send()
            .await
            .unwrap();
        (response, server)
    }

    #[tokio::test]
    async fn rejects_chunked_overflow_without_waiting_for_eof() {
        let (response, server) = response(b"9\r\n123456789\r\n").await;
        let result =
            tokio::time::timeout(Duration::from_millis(300), read_image_bytes(response, 8)).await;
        server.abort();
        assert!(
            matches!(result, Ok(Err(ImageBodyError::TooLarge))),
            "must stop as soon as the byte budget is exceeded: {result:?}"
        );
    }

    #[tokio::test]
    async fn accepts_exact_limit_across_chunks() {
        let (response, server) = response(b"3\r\n123\r\n5\r\n45678\r\n0\r\n\r\n").await;
        let result = read_image_bytes(response, 8).await;
        server.abort();
        assert_eq!(result.unwrap(), b"12345678");
    }

    #[tokio::test]
    async fn rejects_cumulative_overflow_before_eof() {
        let (response, server) = response(b"4\r\n1234\r\n4\r\n5678\r\n1\r\n9\r\n").await;
        let result =
            tokio::time::timeout(Duration::from_millis(300), read_image_bytes(response, 8)).await;
        server.abort();
        assert!(matches!(result, Ok(Err(ImageBodyError::TooLarge))));
    }

    #[tokio::test]
    async fn response_body_holds_slot_until_dropped() {
        use futures_util::StreamExt;
        use std::sync::Arc;
        let slots = Arc::new(tokio::sync::Semaphore::new(2));
        let first = slots.clone().acquire_owned().await.unwrap();
        let second = slots.clone().acquire_owned().await.unwrap();
        let mut body = ImageResponseBody::new(vec![1, 2, 3], first);
        assert!(slots.clone().try_acquire_owned().is_err());
        assert_eq!(body.next().await.unwrap().unwrap().as_ref(), &[1, 2, 3]);
        assert!(slots.clone().try_acquire_owned().is_err());
        drop(body);
        assert_eq!(slots.available_permits(), 1);
        drop(second);
        assert_eq!(slots.available_permits(), 2);
    }

    #[tokio::test]
    async fn accepts_empty_response() {
        let (response, server) = response(b"0\r\n\r\n").await;
        let result = read_image_bytes(response, 0).await;
        server.abort();
        assert!(result.unwrap().is_empty());
    }
}
