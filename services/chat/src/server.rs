//! The connections, and the end of an instance. Anybody may open a connection, so
//! each holds little, and none stays whose other side does not read or does not
//! say what it wants.

use std::io;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use rustix::process::{Resource, getrlimit};
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::Semaphore;
use tokio::time::{sleep, timeout};
use tokio_io_timeout::TimeoutStream;
use tokio_util::sync::CancellationToken;

use crate::{App, Instance, Stage, store};

const CONNECTIONS: u32 = 4096;
/// Every connection may need one to the gateway.
const OPEN_FILES: u64 = 2 * CONNECTIONS as u64;
/// What is kept of a connection's bytes, in each direction.
const BUFFER: usize = 32 * 1024;
const HEADER_TIME: Duration = Duration::from_secs(60);
/// How long the other side may take nothing of what is sent to it.
const SILENCE: Duration = Duration::from_secs(20);

/// Without enough open files, strangers with idle connections could end everybody's
/// calls to the gateway.
pub fn check_open_files() -> Result<(), String> {
    // None is no limit.
    match getrlimit(Resource::Nofile).current {
        Some(limit) if limit < OPEN_FILES => Err(format!(
            "the process may open {limit} files, and needs {OPEN_FILES}: raise nofile"
        )),
        _ => Ok(()),
    }
}

/// Serves everybody who connects, until the process is asked to end (SIGTERM).
/// Then nothing new starts, and it returns once the runs and whoever follows them
/// are done, or when their time is up.
pub async fn serve(listener: TcpListener, instance: Instance) -> io::Result<()> {
    let mut asked = signal(SignalKind::terminate())?;
    let Instance { app, router } = instance;
    let server = Server::new(listener, router, CONNECTIONS, SILENCE);
    tokio::select! {
        () = server.accept() => {}
        _ = asked.recv() => {}
    }
    app.enter(Stage::Ending);
    let end = async {
        // Whoever comes back to a run still finds it.
        tokio::select! {
            () = server.accept() => {}
            () = runs_end(&app) => {}
        }
        server.close().await;
        // One that a request started before all this.
        runs_end(&app).await;
        // The notices of the last ones.
        app.notices.close();
        app.notices.wait().await;
    };
    if timeout(app.timing.stop_within, end).await.is_err() {
        let runs = app.registry.unfinished().len();
        tracing::warn!(runs, "ended before its runs");
        // A failure is logged where it happens. The leases run out soon.
        let _ = store::interrupt_instance(&app.database.leases, &app.instance).await;
    }
    Ok(())
}

async fn runs_end(app: &App) {
    while !app.registry.unfinished().is_empty() {
        sleep(Duration::from_millis(100)).await;
    }
}

struct Server {
    listener: TcpListener,
    router: Router,
    connections: u32,
    places: Arc<Semaphore>,
    silence: Duration,
    closing: CancellationToken,
}

impl Server {
    fn new(listener: TcpListener, router: Router, connections: u32, silence: Duration) -> Self {
        Self {
            listener,
            router,
            connections,
            places: Arc::new(Semaphore::new(connections as usize)),
            silence,
            closing: CancellationToken::new(),
        }
    }

    /// Takes connections for as long as it is asked to.
    async fn accept(&self) {
        while let Ok(place) = self.places.clone().acquire_owned().await {
            let Ok((stream, _)) = self.listener.accept().await else {
                // Such as too many open files. That passes.
                sleep(Duration::from_millis(100)).await;
                continue;
            };
            let mut stream = TimeoutStream::new(stream);
            stream.set_write_timeout(Some(self.silence));
            let service = TowerToHyperService::new(self.router.clone());
            let closing = self.closing.clone();
            tokio::spawn(async move {
                let _place = place;
                let mut connection = pin!(
                    http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_TIME)
                        .max_buf_size(BUFFER)
                        .serve_connection(TokioIo::new(Box::pin(stream)), service)
                );
                // It ends in an error when the other side leaves or is too slow.
                tokio::select! {
                    _ = connection.as_mut() => {}
                    () = closing.cancelled() => {
                        connection.as_mut().graceful_shutdown();
                        let _ = connection.await;
                    }
                }
            });
        }
    }

    /// Lets every connection finish its request, and waits for that.
    async fn close(&self) {
        self.closing.cancel();
        let _ = self.places.acquire_many(self.connections).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, Bytes};
    use axum::routing::get;
    use futures_util::{StreamExt, stream};
    use std::convert::Infallible;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    #[tokio::test]
    async fn who_reads_nothing_is_dropped_and_makes_place() {
        let held = Arc::new(());
        let answer = held.clone();
        let router = Router::new()
            .route(
                "/large",
                get(async move || {
                    let piece = Ok::<_, Infallible>(Bytes::from(vec![0; 64 * 1024]));
                    Body::from_stream(stream::repeat(piece).map(move |piece| {
                        let _held = &answer;
                        piece
                    }))
                }),
            )
            .route("/small", get("small"));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = Server::new(listener, router, 1, Duration::from_millis(300));
        tokio::spawn(async move { server.accept().await });

        let mut idle = TcpStream::connect(address).await.unwrap();
        idle.write_all(b"GET /large HTTP/1.1\r\nhost: here\r\n\r\n")
            .await
            .unwrap();
        while Arc::strong_count(&held) < 3 {
            sleep(Duration::from_millis(5)).await;
        }
        // The only place is taken until the reader has been silent for too long.
        let mut next = TcpStream::connect(address).await.unwrap();
        next.write_all(b"GET /small HTTP/1.1\r\nhost: here\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut read = String::new();
        let reading = next.read_to_string(&mut read);
        tokio::time::timeout(Duration::from_secs(30), reading)
            .await
            .expect("the silent reader is dropped")
            .unwrap();
        assert!(read.ends_with("small"), "{read}");
        assert_eq!(Arc::strong_count(&held), 2, "the answer is gone");
    }
}
