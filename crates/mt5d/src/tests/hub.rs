//! The hub with a shell script as the account runner and fake child daemons on the slot ports.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU16, Ordering},
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, WebSocketUpgrade, ws::Message as WsMessage},
    http::header::{AUTHORIZATION, CONTENT_TYPE},
    response::Response,
    routing::{any, get},
};

use super::*;
use crate::hub::{Config, Hub, service, visitor};

const RUNNER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/tests/hub/fake-account");
const SLOTS: usize = 2;

struct TestHub {
    hub: Arc<Hub>,
    http: SocketAddr,
    root: PathBuf,
}

/// A new directory and a free range of slot ports, each with a fake child on it.
async fn setup() -> (PathBuf, u16) {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    let pid = u16::try_from(std::process::id() % 200).unwrap();
    loop {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let base = 20000 + pid * 100 + n * 5;
        let mut listeners = Vec::new();
        for slot in 1..=SLOTS {
            let port = base + u16::try_from(slot).unwrap();
            match TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => listeners.push(listener),
                Err(_) => break,
            }
        }
        if listeners.len() < SLOTS {
            continue;
        }
        for listener in listeners {
            let router = Router::new()
                .route("/api/ws", get(child_ws))
                .route("/api/{*rest}", any(child_echo));
            tokio::spawn(async move { axum::serve(listener, router).await });
        }
        let root = std::env::temp_dir().join(format!("mt5d-hub-test-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("shm")).unwrap();
        return (root, base);
    }
}

/// Answers with what it got.
async fn child_echo(request: Request) -> Json<Value> {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, 1 << 20).await.unwrap();
    let header = |name| {
        parts
            .headers
            .get(name)
            .map(|v| v.to_str().unwrap().to_string())
    };
    Json(json!({
        "method": parts.method.as_str(),
        "uri": parts.uri.to_string(),
        "type": header(CONTENT_TYPE),
        "auth": header(AUTHORIZATION),
        "body": String::from_utf8_lossy(&body),
    }))
}

/// Sends back every text, the first one (the auth) included.
async fn child_ws(upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(|mut socket| async move {
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, WsMessage::Text(_)) && socket.send(message).await.is_err() {
                return;
            }
        }
    })
}

async fn start_hub(root: &Path, base: u16) -> TestHub {
    let config = Config {
        token: TOKEN.into(),
        data: root.join("data"),
        shm: root.join("shm"),
        account_cmd: RUNNER.into(),
        max_per_user: 2,
        max_total: SLOTS,
        trading: false,
        child_port: base,
    };
    let hub = Arc::new(Hub::load(config).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http = listener.local_addr().unwrap();
    let app = service(hub.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    TestHub {
        hub,
        http,
        root: root.into(),
    }
}

async fn start() -> TestHub {
    let (root, base) = setup().await;
    start_hub(&root, base).await
}

impl TestHub {
    async fn call(&self, method: &str, path: &str, session: &str, body: Value) -> (u16, Value) {
        let body = if body.is_null() {
            String::new()
        } else {
            body.to_string()
        };
        call(self.http, method, path, session, &body).await
    }

    async fn login(&self, password: &str) -> String {
        let (status, body) = self
            .call("POST", "/api/session", "", json!({"password": password}))
            .await;
        assert_eq!(status, 200, "{body}");
        body["session"].as_str().unwrap().into()
    }

    /// Adds a user and logs in as them.
    async fn user(&self, admin: &str, name: &str) -> String {
        let password = format!("{name}-password");
        let body = json!({"name": name, "password": password});
        let (status, _) = self.call("POST", "/api/admin/users", admin, body).await;
        assert_eq!(status, 201);
        self.login(&password).await
    }

    async fn add(&self, session: &str, login: u64) -> (u16, Value) {
        let body = json!({"login": login, "password": "mt5-secret", "server": "Demo-Server"});
        self.call("POST", "/api/accounts", session, body).await
    }

    /// Adds an account and waits until it is connected.
    async fn connected(&self, session: &str, login: u64) -> String {
        let (status, body) = self.add(session, login).await;
        assert_eq!(status, 202, "{body}");
        let id = body["id"].as_str().unwrap().to_string();
        self.until(session, &id, "connected").await;
        id
    }

    async fn until(&self, session: &str, id: &str, state: &str) -> Value {
        timeout(WAIT, async {
            loop {
                let (_, list) = self
                    .call("GET", "/api/accounts", session, Value::Null)
                    .await;
                let account = list.as_array().unwrap().iter().find(|a| a["id"] == id);
                if let Some(account) = account.filter(|a| a["state"] == state) {
                    return account.clone();
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{id} never became {state}"))
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.root.join("data/accounts").join(id)
    }

    fn read(&self, file: &str) -> String {
        fs::read_to_string(self.root.join("data").join(file)).unwrap()
    }
}

#[tokio::test]
async fn hub_limits_failed_logins() {
    let hub = start().await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let wrong = || {
        let body = json!({"password": "wrong-password"});
        hub.call("POST", "/api/session", "", body)
    };
    // At once, and with logins that work in between: neither gets past the limit.
    let (a, b, c, d, e, ok) = tokio::join!(wrong(), wrong(), wrong(), wrong(), wrong(), async {
        hub.login("alice-password").await
    });
    let (f, g, h, i, j) = tokio::join!(wrong(), wrong(), wrong(), wrong(), wrong());
    for (status, _) in [a, b, c, d, e, f, g, h, i, j] {
        assert_eq!(status, 401);
    }
    let (status, body) = wrong().await;
    assert_eq!(status, 429);
    assert!((1..=600).contains(&body["retry_s"].as_u64().unwrap()));
    // The right password neither, or it would show that it is right.
    let body = json!({"password": TOKEN});
    assert_eq!(hub.call("POST", "/api/session", "", body).await.0, 429);
    for session in [&admin, &alice, &ok] {
        assert_eq!(
            hub.call("GET", "/api/me", session, Value::Null).await.0,
            200
        );
    }
}

#[test]
fn knows_the_visitor_behind_a_proxy() {
    let seen = |peer: &str, forwarded: &[&str]| {
        let mut headers = axum::http::HeaderMap::new();
        for value in forwarded {
            headers.append("x-forwarded-for", value.parse().unwrap());
        }
        visitor(peer.parse().unwrap(), &headers).to_string()
    };
    assert_eq!(seen("10.0.1.4", &["203.0.113.7"]), "203.0.113.7");
    assert_eq!(seen("::ffff:172.18.0.2", &["203.0.113.7"]), "203.0.113.7");
    // Only the last address comes from the proxy.
    assert_eq!(seen("10.0.1.4", &["1.2.3.4, 203.0.113.7"]), "203.0.113.7");
    assert_eq!(seen("10.0.1.4", &["1.2.3.4", "203.0.113.7"]), "203.0.113.7");
    assert_eq!(seen("198.51.100.9", &["203.0.113.7"]), "198.51.100.9");
    assert_eq!(seen("10.0.1.4", &["nonsense"]), "10.0.1.4");
    assert_eq!(seen("10.0.1.4", &[]), "10.0.1.4");
    assert_eq!(
        seen("10.0.1.4", &["2001:db8:1:2:3:4:5:6"]),
        "2001:db8:1:2::"
    );
}

#[tokio::test]
async fn hub_logins_and_admin_only_routes() {
    let hub = start().await;
    let (status, body) = hub
        .call("POST", "/api/session", "", json!({"password": TOKEN}))
        .await;
    assert_eq!(status, 200);
    assert_eq!(body["user"], json!({"name": "admin", "admin": true}));
    let admin = body["session"].as_str().unwrap().to_string();
    assert_eq!(admin.len(), 64);

    let begun = Instant::now();
    let (status, _) = hub
        .call(
            "POST",
            "/api/session",
            "",
            json!({"password": "wrong-password"}),
        )
        .await;
    assert_eq!(status, 401);
    assert!(begun.elapsed() >= Duration::from_secs(1));
    assert_eq!(hub.call("GET", "/api/me", "", Value::Null).await.0, 401);
    assert_eq!(hub.call("GET", "/api/me", "nope", Value::Null).await.0, 401);

    let alice = hub.user(&admin, "alice").await;
    let (_, me) = hub.call("GET", "/api/me", &alice, Value::Null).await;
    assert_eq!(
        me,
        json!({"name": "alice", "admin": false, "max_accounts": 2, "trading": false})
    );
    for (method, path) in [
        ("GET", "/api/admin/users"),
        ("POST", "/api/admin/users"),
        ("PUT", "/api/admin/users/alice/password"),
        ("DELETE", "/api/admin/users/alice"),
    ] {
        let body = json!({"name": "eve", "password": "eve-password"});
        assert_eq!(hub.call(method, path, &alice, body).await.0, 403, "{path}");
    }
    let (status, list) = hub
        .call("GET", "/api/admin/users", &admin, Value::Null)
        .await;
    assert_eq!(status, 200);
    assert_eq!(list, json!([{"name": "alice", "accounts": 0}]));
    let users = hub.read("users.json");
    assert!(users.contains("$argon2id$") && !users.contains("alice-password"));

    assert_eq!(
        hub.call("DELETE", "/api/session", &alice, Value::Null)
            .await
            .0,
        200
    );
    assert_eq!(hub.call("GET", "/api/me", &alice, Value::Null).await.0, 401);

    let old = hub.login("alice-password").await;
    let body = json!({"password": "new-alice-password"});
    let path = "/api/admin/users/alice/password";
    assert_eq!(hub.call("PUT", path, &admin, body).await.0, 200);
    assert_eq!(hub.call("GET", "/api/me", &old, Value::Null).await.0, 401);
    let (status, _) = hub
        .call(
            "POST",
            "/api/session",
            "",
            json!({"password": "alice-password"}),
        )
        .await;
    assert_eq!(status, 401);
    hub.login("new-alice-password").await;
}

#[tokio::test]
async fn hub_password_and_name_rules() {
    let hub = start().await;
    let admin = hub.login(TOKEN).await;
    hub.user(&admin, "alice").await;
    let add = |name: &str, password: &str| json!({"name": name, "password": password});
    for (body, status) in [
        (add("bob", "short"), 400),
        (add("bob", TOKEN), 400),
        (add("bob", "alice-password"), 400),
        (add("Bob", "bob-password"), 400),
        (add("admin", "bob-password"), 400),
        (add("", "bob-password"), 400),
        (add(&"b".repeat(33), "bob-password"), 400),
        (add("alice", "other-password"), 409),
    ] {
        let (got, answer) = hub.call("POST", "/api/admin/users", &admin, body).await;
        assert_eq!(got, status, "{answer}");
    }
    let (_, answer) = hub
        .call(
            "POST",
            "/api/admin/users",
            &admin,
            add("alice", "x-password"),
        )
        .await;
    assert_eq!(answer["error"], "exists");
    hub.user(&admin, "bob").await;
    let path = "/api/admin/users/bob/password";
    let body = json!({"password": "alice-password"});
    assert_eq!(hub.call("PUT", path, &admin, body).await.0, 400);
    // Its own password again is fine.
    let body = json!({"password": "bob-password"});
    assert_eq!(hub.call("PUT", path, &admin, body.clone()).await.0, 200);
    let path = "/api/admin/users/nobody/password";
    assert_eq!(hub.call("PUT", path, &admin, body).await.0, 404);
    let path = "/api/admin/users/nobody";
    assert_eq!(hub.call("DELETE", path, &admin, Value::Null).await.0, 404);
}

#[tokio::test]
async fn hub_account_limits_and_ownership() {
    let hub = start().await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let bob = hub.user(&admin, "bob").await;

    let id = hub.connected(&alice, 123).await;
    assert_eq!(id.len(), 12);
    let account = hub.until(&alice, &id, "connected").await;
    assert_eq!(
        account,
        json!({"id": id, "login": 123, "server": "Demo-Server", "state": "connected", "error": null})
    );
    let dir = hub.dir(&id);
    assert_eq!(
        fs::read_to_string(dir.join("start-mode")).unwrap().trim(),
        "-rw-------"
    );
    assert_eq!(
        fs::read_to_string(dir.join("start-seen")).unwrap(),
        "[Common]\nLogin=123\nPassword=***\nServer=Demo-Server\n"
    );
    assert!(fs::read_dir(hub.root.join("shm")).unwrap().next().is_none());
    let stored = hub.read("accounts.json");
    assert!(stored.contains("Demo-Server") && !stored.contains("mt5-secret"));

    let (status, body) = hub.add(&alice, 123).await;
    assert_eq!((status, &body["error"]), (409, &json!("exists")));
    hub.connected(&alice, 124).await;
    let (status, body) = hub.add(&alice, 125).await;
    assert_eq!((status, &body["error"]), (409, &json!("limit-user")));
    let (status, body) = hub.add(&bob, 200).await;
    assert_eq!((status, &body["error"]), (503, &json!("limit-total")));

    let (_, list) = hub.call("GET", "/api/accounts", &bob, Value::Null).await;
    assert_eq!(list, json!([]));
    let password = json!({"password": "mt5-secret"});
    for (method, path) in [
        ("POST", format!("/api/accounts/{id}/stop")),
        ("POST", format!("/api/accounts/{id}/start")),
        ("DELETE", format!("/api/accounts/{id}")),
        ("GET", format!("/api/a/{id}/account")),
    ] {
        let (status, _) = hub.call(method, &path, &bob, password.clone()).await;
        assert_eq!(status, 404, "{path}");
    }
    let (_, users) = hub
        .call("GET", "/api/admin/users", &admin, Value::Null)
        .await;
    assert_eq!(
        users,
        json!([{"name": "alice", "accounts": 2}, {"name": "bob", "accounts": 0}])
    );

    // A refused login frees its slot.
    let path = format!("/api/accounts/{id}/stop");
    assert_eq!(hub.call("POST", &path, &alice, Value::Null).await.0, 200);
    let (status, body) = hub.add(&bob, 666).await;
    assert_eq!(status, 202);
    let refused = body["id"].as_str().unwrap();
    let account = hub.until(&bob, refused, "failed").await;
    assert_eq!(account["error"], "invalid-account");
    hub.connected(&bob, 201).await;
}

#[tokio::test]
async fn hub_proxies_rest_and_ws() {
    let hub = start().await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let id = hub.connected(&alice, 123).await;
    let token = fs::read_to_string(hub.dir(&id).join("child-token")).unwrap();
    assert!(token.len() >= 32);

    let path = format!("/api/a/{id}/orders/7?x=1%202");
    let (status, echo) = hub.call("PUT", &path, &alice, json!({"sl": 1})).await;
    assert_eq!(status, 200);
    assert_eq!(
        echo,
        json!({"method": "PUT", "uri": "/api/orders/7?x=1%202", "type": "application/json",
            "auth": format!("Bearer {token}"), "body": "{\"sl\":1}"})
    );

    let url = format!("ws://{}/api/a/{id}/ws", hub.http);
    let (mut ws, _) = connect_async(&url).await.unwrap();
    ws.send(Message::text(json!({"session": alice}).to_string()))
        .await
        .unwrap();
    assert_eq!(next_event(&mut ws).await, json!({"token": token}));
    ws.send(Message::text("[1]")).await.unwrap();
    assert_eq!(next_event(&mut ws).await, json!([1]));

    let (mut ws, _) = connect_async(&url).await.unwrap();
    ws.send(Message::text(json!({"session": "nope"}).to_string()))
        .await
        .unwrap();
    let message = timeout(WAIT, ws.next()).await.unwrap();
    assert!(matches!(message, Some(Ok(Message::Close(_))) | None));

    let path = format!("/api/accounts/{id}/stop");
    assert_eq!(hub.call("POST", &path, &alice, Value::Null).await.0, 200);
    let (status, body) = hub
        .call("GET", &format!("/api/a/{id}/account"), &alice, Value::Null)
        .await;
    assert_eq!((status, &body["error"]), (409, &json!("not-connected")));
}

#[tokio::test]
async fn hub_stop_start_and_delete() {
    let hub = start().await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let bob = hub.user(&admin, "bob").await;
    let id = hub.connected(&alice, 123).await;

    let path = format!("/api/accounts/{id}/stop");
    assert_eq!(hub.call("POST", &path, &alice, Value::Null).await.0, 200);
    let account = hub.until(&alice, &id, "stopped").await;
    assert_eq!(account["error"], Value::Null);
    assert!(hub.dir(&id).exists());
    let path = format!("/api/accounts/{id}/start");
    let password = json!({"password": "mt5-secret"});
    assert_eq!(
        hub.call("POST", &path, &alice, password.clone()).await.0,
        202
    );
    hub.until(&alice, &id, "connected").await;
    assert_eq!(hub.call("POST", &path, &alice, password).await.0, 409);

    let path = format!("/api/accounts/{id}");
    assert_eq!(hub.call("DELETE", &path, &alice, Value::Null).await.0, 200);
    assert!(!hub.dir(&id).exists());
    let (_, list) = hub.call("GET", "/api/accounts", &alice, Value::Null).await;
    assert_eq!(list, json!([]));

    let theirs = hub.connected(&bob, 200).await;
    let path = "/api/admin/users/bob";
    assert_eq!(hub.call("DELETE", path, &admin, Value::Null).await.0, 200);
    assert!(!hub.dir(&theirs).exists());
    assert_eq!(hub.call("GET", "/api/me", &bob, Value::Null).await.0, 401);
    assert!(!hub.read("accounts.json").contains(&theirs));
    let (_, users) = hub
        .call("GET", "/api/admin/users", &admin, Value::Null)
        .await;
    assert_eq!(users, json!([{"name": "alice", "accounts": 0}]));
    // Both slots are free again.
    hub.connected(&alice, 300).await;
    hub.connected(&alice, 301).await;
}

#[tokio::test]
async fn hub_restart_shows_accounts_stopped() {
    let (root, base) = setup().await;
    let hub = start_hub(&root, base).await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let id = hub.connected(&alice, 123).await;
    hub.hub.shutdown().await;
    hub.until(&alice, &id, "stopped").await;

    let hub = start_hub(&root, base).await;
    assert_eq!(hub.call("GET", "/api/me", &alice, Value::Null).await.0, 401);
    let alice = hub.login("alice-password").await;
    let account = hub.until(&alice, &id, "stopped").await;
    assert_eq!(account["login"], 123);
    let path = format!("/api/accounts/{id}/start");
    let password = json!({"password": "mt5-secret"});
    assert_eq!(hub.call("POST", &path, &alice, password).await.0, 202);
    hub.until(&alice, &id, "connected").await;
}

#[tokio::test]
async fn hub_brokers_come_from_connected_accounts() {
    let (root, base) = setup().await;
    let hub = start_hub(&root, base).await;
    let admin = hub.login(TOKEN).await;
    let alice = hub.user(&admin, "alice").await;
    let bob = hub.user(&admin, "bob").await;
    assert_eq!(
        hub.call("GET", "/api/brokers", "", Value::Null).await.0,
        401
    );

    let typo = json!({"login": 666, "password": "mt5-secret", "server": "Typo-Server"});
    let (_, body) = hub.call("POST", "/api/accounts", &alice, typo).await;
    hub.until(&alice, body["id"].as_str().unwrap(), "failed")
        .await;
    let (status, list) = hub.call("GET", "/api/brokers", &bob, Value::Null).await;
    assert_eq!((status, list), (200, json!([])));

    let id = hub.connected(&alice, 123).await;
    let (_, list) = hub.call("GET", "/api/brokers", &bob, Value::Null).await;
    assert_eq!(list, json!(["Demo-Server"]));
    assert!(!hub.read("brokers.json").contains("Typo"));

    let path = format!("/api/accounts/{id}");
    assert_eq!(hub.call("DELETE", &path, &alice, Value::Null).await.0, 200);
    let (_, list) = hub.call("GET", "/api/brokers", &bob, Value::Null).await;
    assert_eq!(list, json!(["Demo-Server"]));

    let hub = start_hub(&root, base).await;
    let bob = hub.login("bob-password").await;
    let (_, list) = hub.call("GET", "/api/brokers", &bob, Value::Null).await;
    assert_eq!(list, json!(["Demo-Server"]));
}
