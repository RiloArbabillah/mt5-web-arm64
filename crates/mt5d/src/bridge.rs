use std::{io, sync::Arc, time::Duration};

use serde::Deserialize;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{
        TcpListener, TcpStream,
        tcp::{OwnedReadHalf, OwnedWriteHalf},
    },
    sync::mpsc,
    time::{Instant, sleep, timeout, timeout_at},
};
use tracing::{info, warn};

use crate::state::{App, Hello, Message};

const MAX_LINE: u64 = 4 * 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const BEAT_TIMEOUT: Duration = Duration::from_secs(5);

/// The first line; only `hello` is accepted there.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum First {
    Hello(Hello),
}

pub async fn serve(listener: TcpListener, app: Arc<App>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(handle(stream, app.clone()));
            }
            Err(e) => {
                warn!("bridge accept failed: {e}");
                sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

async fn handle(stream: TcpStream, app: Arc<App>) {
    let _ = stream.set_nodelay(true);
    let (read, write) = stream.into_split();
    let mut read = BufReader::new(read);

    let hello = match timeout(HELLO_TIMEOUT, read_line(&mut read)).await {
        Ok(Ok(line)) => match serde_json::from_slice(&line) {
            Ok(First::Hello(hello)) if hello.v == 1 => hello,
            _ => return warn!("bridge connection dropped: first line is not a v1 hello"),
        },
        Ok(Err(e)) => return warn!("bridge connection dropped before hello: {e}"),
        Err(_) => return warn!("bridge connection dropped: no hello in time"),
    };

    info!(build = hello.build, demo = hello.demo, "EA connected");
    let (conn, queue) = app.connect(hello);
    let reason = tokio::select! {
        reason = receive(read, &app, conn) => reason,
        reason = send(write, queue) => reason,
    };
    app.disconnect(conn);
    info!("EA disconnected: {reason}");
}

/// Applies messages until the connection must end; returns the reason.
async fn receive(mut read: BufReader<OwnedReadHalf>, app: &App, conn: u64) -> String {
    let mut deadline = Instant::now() + BEAT_TIMEOUT;
    loop {
        let line = match timeout_at(deadline, read_line(&mut read)).await {
            Ok(Ok(line)) => line,
            Ok(Err(e)) => return e.to_string(),
            Err(_) => return "no beat in time".into(),
        };
        // The parse error can quote account figures, so it is not logged.
        let Ok(message) = serde_json::from_slice(&line) else {
            return "malformed message".into();
        };
        if matches!(message, Message::Beat) {
            deadline = Instant::now() + BEAT_TIMEOUT;
        } else if Instant::now() > deadline {
            // A steady stream of other messages never lets the read time out.
            return "no beat in time".into();
        }
        app.apply(conn, message);
    }
}

/// Writes requests until the queue closes, which means the connection was replaced.
async fn send(mut write: OwnedWriteHalf, mut queue: mpsc::Receiver<String>) -> String {
    while let Some(line) = queue.recv().await {
        if let Err(e) = write.write_all(line.as_bytes()).await {
            return e.to_string();
        }
    }
    "closed by mt5d".into()
}

async fn read_line(read: &mut BufReader<OwnedReadHalf>) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    read.take(MAX_LINE).read_until(b'\n', &mut line).await?;
    if line.last() == Some(&b'\n') {
        Ok(line)
    } else if line.len() as u64 == MAX_LINE {
        Err(io::Error::other("line too long"))
    } else {
        Err(io::ErrorKind::UnexpectedEof.into())
    }
}
