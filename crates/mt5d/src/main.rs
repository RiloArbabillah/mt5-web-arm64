mod bridge;
mod experts;
mod http;
mod hub;
mod lab;
mod mcp;
mod programs;
mod state;
mod tester;
#[cfg(test)]
mod tests;
mod xlsx;

use std::{env, error::Error, sync::Arc, time::Duration};

use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    sync::oneshot,
    time::timeout,
};
use tracing::{info, warn};

use lab::{Config, Lab};
use state::App;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().init();
    if env::args().nth(1).as_deref() == Some("hub") {
        return hub::serve().await;
    }

    let token = env::var("MT5D_TOKEN").unwrap_or_default();
    if token.chars().count() < 16 {
        return Err("MT5D_TOKEN must be set to at least 16 characters".into());
    }
    let symbols = env::var("MT5D_SYMBOLS").unwrap_or_default();
    let symbols = symbols
        .split(',')
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .collect();
    let symbols = state::clean_symbols(symbols)?;
    // Off unless the value is exactly "1".
    let trading = env::var("MT5_TRADING").is_ok_and(|v| v == "1");
    let bridge_addr = env::var("MT5D_BRIDGE_ADDR").unwrap_or("127.0.0.1:47391".into());
    let http_addr = env::var("MT5D_HTTP_ADDR").unwrap_or("127.0.0.1:8080".into());

    let mut sigterm = signal(SignalKind::terminate())?;
    let mut sigint = signal(SignalKind::interrupt())?;

    let app = Arc::new(App::new(token, symbols, trading, REQUEST_TIMEOUT));
    let lab = Arc::new(Lab::new(app.clone(), Config::from_env())?);
    let bridge_listener = TcpListener::bind(&bridge_addr).await?;
    let http_listener = TcpListener::bind(&http_addr).await?;
    info!(trading, "bridge on {bridge_addr}, http on {http_addr}");

    tokio::spawn(lab.clone().watch_experts());
    let bridge = tokio::spawn(bridge::serve(bridge_listener, app.clone()));
    let (stop, stopped) = oneshot::channel::<()>();
    let server = axum::serve(http_listener, http::router(app.clone(), lab.clone()))
        .with_graceful_shutdown(async { drop(stopped.await) });
    let server = tokio::spawn(async move { server.await });

    tokio::select! {
        _ = sigterm.recv() => {}
        _ = sigint.recv() => {}
    }
    info!("shutting down");
    // Before anything else: the entrypoint closes the terminal once this process ends.
    lab.shutdown().await;
    bridge.abort();
    // Fails pending requests and closes WebSockets, so the server can drain.
    app.close();
    let _ = stop.send(());
    match timeout(SHUTDOWN_TIMEOUT, server).await {
        Ok(result) => result??,
        Err(_) => warn!("open HTTP connections did not finish in time"),
    }
    Ok(())
}
