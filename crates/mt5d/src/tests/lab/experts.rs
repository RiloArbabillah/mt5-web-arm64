use super::*;

async fn start_trading() -> (Daemon, Fake, Arc<Lab>) {
    let fake = Fake::start().await;
    let (daemon, lab) = join_with(&fake, true).await;
    (daemon, fake, lab)
}

fn expert(tf: &str, trade: bool) -> Value {
    json!({"program": MACD, "symbol": "EURUSD", "tf": tf, "inputs": {"InpLots": 0.2},
        "trade": trade})
}

impl Daemon {
    async fn start_expert(&self, tf: &str, trade: bool) -> u64 {
        let body = expert(tf, trade);
        let (status, body) = self.send("POST", "/api/experts", &body).await;
        assert_eq!(status, 201, "{body}");
        body["id"].as_u64().unwrap()
    }

    async fn expert(&self, id: u64) -> Value {
        let (_, list) = self.get("/api/experts").await;
        let mut list = list.as_array().unwrap().iter();
        list.find(|e| e["id"] == id).unwrap().clone()
    }

    /// Waits longer than others: the daemon itself waits for an EA to appear.
    async fn until_expert(&self, id: u64, state: &str) -> Value {
        for _ in 0..4000 {
            let expert = self.expert(id).await;
            if expert["state"] == state {
                return expert;
            }
            sleep(Duration::from_millis(5)).await;
        }
        panic!("never {state}: {}", self.expert(id).await)
    }

    async fn running(&self, tf: &str, trade: bool) -> u64 {
        let id = self.start_expert(tf, trade).await;
        self.until_expert(id, "running").await;
        id
    }

    async fn stop_all(&self) -> Value {
        let (status, body) = self.call("POST", "/api/experts/stop-all", TOKEN, "").await;
        assert_eq!(status, 200);
        body
    }
}

impl Fake {
    /// The EAs besides Mt5Bridge, and whether they may trade.
    fn experts(&self) -> Vec<bool> {
        let terminal = self.terminal.lock().unwrap();
        let bridge = &terminal.charts["1"].expert;
        assert_eq!(bridge.as_ref().unwrap().0["name"], "Mt5Bridge");
        let experts = terminal.charts.iter().filter(|(id, _)| *id != "1");
        experts
            .filter_map(|(_, chart)| Some(chart.expert.as_ref()?.1))
            .collect()
    }

    fn fault(&self, tool: &'static str, fault: Fault) {
        self.set(|t| {
            t.faults.insert(tool, fault);
        });
    }
}

#[tokio::test]
async fn runs_and_stops_an_expert() {
    let (daemon, fake, _) = start_lab().await;
    // The symbol and tf of Mt5Bridge: it keeps its chart.
    let id = daemon.running("M1", false).await;
    assert_eq!(fake.experts(), [false]);
    let expert = daemon.expert(id).await;
    assert_eq!(expert["program"]["id"], MACD);
    assert_eq!(expert["inputs"], json!({"InpLots": "0.2", "InpMode": "5"}));
    assert_eq!(expert["changed"], json!(["InpLots"]));
    assert_eq!(expert["trade"], false);
    assert_eq!(expert["log"][0]["text"], "init");
    for field in ["ended_ms", "error", "reason"] {
        assert!(expert[field].is_null());
    }

    let again = json!({"program": MACD, "symbol": "EURUSD", "tf": "M1"});
    assert_eq!(daemon.send("POST", "/api/experts", &again).await.0, 409);
    let stop = format!("/api/experts/{id}/stop");
    let (status, body) = daemon.call("POST", &stop, TOKEN, "").await;
    assert_eq!((status, &body["state"]), (200, &json!("stopped")));
    assert_eq!((fake.experts().len(), fake.charts()), (0, 2));
    let expert = daemon.expert(id).await;
    assert_eq!(expert["reason"], "request");
    assert!(expert["ended_ms"].is_u64());
    assert_eq!(daemon.call("POST", &stop, TOKEN, "").await.0, 409);
    assert_eq!(
        daemon
            .call("POST", "/api/experts/1/stop", TOKEN, "")
            .await
            .0,
        404
    );
    let text = fs::read_to_string(fake.root().join("experts.json")).unwrap();
    assert!(!text.contains("Private"));
}

#[tokio::test]
async fn checks_an_expert_before_it_starts() {
    let (daemon, fake, _) = start_lab().await;
    for (field, value, status) in [
        ("symbol", json!("NOPE"), 400),
        ("tf", json!("H7"), 400),
        ("program", json!("mt5bridge"), 404),
        ("inputs", json!({"Nope": 1}), 400),
        ("inputs", json!({"InpLots": "1,InpMode=0"}), 400),
        ("extra", json!(1), 400),
        // MT5_TRADING is not 1.
        ("trade", json!(true), 403),
    ] {
        let mut body = expert("H1", false);
        body[field] = value;
        let (got, answer) = daemon.send("POST", "/api/experts", &body).await;
        assert_eq!(got, status, "{field}: {answer}");
    }
    fake.set(|t| t.may_trade = true);
    let body = expert("H1", false);
    assert_eq!(daemon.send("POST", "/api/experts", &body).await.0, 503);
    assert_eq!(fake.calls("chart_open"), 0);
    assert_eq!(daemon.get("/api/experts").await.1, json!([]));
}

#[tokio::test]
async fn trades_only_on_a_demo_account() {
    let (daemon, fake, _) = start_trading().await;
    let id = daemon.running("H1", true).await;
    assert_eq!(fake.experts(), [true]);
    assert_eq!(fake.calls("chart_add_expert"), 0);
    assert!(fake.files("MQL5/Profiles/Templates").is_empty());
    daemon.stop_all().await;
    assert_eq!(daemon.expert(id).await["state"], "stopped");

    // Each side alone is enough to refuse.
    fake.set(|t| t.demo = false);
    for trade in [false, true] {
        let body = expert("H1", trade);
        assert_eq!(daemon.send("POST", "/api/experts", &body).await.0, 403);
    }
    fake.set(|t| t.demo = true);
    daemon.bridge_ea(&fake, false, true).await;
    for trade in [false, true] {
        let body = expert("H1", trade);
        assert_eq!(daemon.send("POST", "/api/experts", &body).await.0, 403);
    }
    assert_eq!(fake.calls("chart_open"), 1);
}

#[tokio::test]
async fn stops_all_when_the_account_changes() {
    let (daemon, fake, _) = start_trading().await;
    for change in 0..3 {
        let ids = [
            daemon.running("H1", true).await,
            daemon.running("H4", false).await,
        ];
        // The same account again is fine.
        daemon.bridge_ea(&fake, true, true).await;
        sleep(Duration::from_millis(100)).await;
        assert_eq!(fake.experts().len(), 2);
        match change {
            0 => fake.set(|t| t.login = 2),
            1 => fake.set(|t| t.demo = false),
            _ => {}
        }
        daemon.bridge_ea(&fake, change != 2, true).await;
        for id in ids {
            let expert = daemon.until_expert(id, "stopped").await;
            assert_eq!(expert["reason"], "account");
        }
        assert!(fake.experts().is_empty());
        fake.set(|t| t.demo = true);
        daemon.bridge_ea(&fake, true, true).await;
    }
}

#[tokio::test]
async fn never_starts_twice_after_a_lost_answer() {
    let (daemon, fake, _) = start_trading().await;
    // It runs, as the chart shows.
    fake.fault("chart_add_expert", Fault::Lost);
    daemon.running("H1", false).await;
    assert_eq!(fake.calls("chart_add_expert"), 1);
    fake.set(|t| t.faults.clear());
    daemon.stop_all().await;

    // Nobody knows the chart: it is closed again.
    fake.fault("chart_open", Fault::Lost);
    let id = daemon.start_expert("H1", false).await;
    daemon.until_expert(id, "failed").await;
    assert_eq!((fake.calls("chart_open"), fake.charts()), (2, 2));
    fake.set(|t| t.faults.clear());

    for (tool, fault, trade) in [
        ("chart_open", Fault::Dropped, false),
        ("chart_add_expert", Fault::Refused, false),
        ("apply_template", Fault::Refused, true),
        ("chart_save_template", Fault::Refused, false),
    ] {
        fake.fault(tool, fault);
        let id = daemon.start_expert("H1", trade).await;
        let expert = daemon.until_expert(id, "failed").await;
        assert!(expert["error"].is_string(), "{tool}: {expert}");
        assert_eq!(fake.charts(), 2, "{tool}");
        fake.set(|t| t.faults.clear());
    }
}

#[tokio::test]
async fn closes_the_chart_when_nothing_starts() {
    let (daemon, fake, _) = start_trading().await;
    fake.fault("apply_template", Fault::Dropped);
    let id = daemon.start_expert("H1", true).await;
    let expert = daemon.until_expert(id, "failed").await;
    assert_eq!(expert["error"], "it did not start, or ended at once");
    assert_eq!(fake.calls("apply_template"), 1);
    assert_eq!(fake.charts(), 2);
}

#[tokio::test]
async fn refuses_another_permission_than_asked() {
    let (daemon, fake, _) = start_trading().await;
    let id = daemon.running("H1", false).await;
    daemon.stop_all().await;
    assert_eq!(daemon.expert(id).await["state"], "stopped");
    fake.set(|t| t.all_trade = true);
    let id = daemon.start_expert("H1", false).await;
    let expert = daemon.until_expert(id, "failed").await;
    let error = expert["error"].as_str().unwrap();
    assert!(error.contains("another permission"), "{error}");
    assert!(fake.experts().is_empty());
}

#[tokio::test]
async fn notices_an_expert_that_ends() {
    let (daemon, fake, _) = start_lab().await;
    let id = daemon.running("H1", false).await;
    fake.set(|t| {
        t.charts.values_mut().for_each(|c| {
            c.expert.take_if(|(e, _)| e["name"] != "Mt5Bridge");
        })
    });
    let expert = daemon.until_expert(id, "stopped").await;
    assert_eq!(expert["reason"], "ended");
    assert_eq!(fake.charts(), 2);
}

#[tokio::test]
async fn lets_several_trade_at_the_same_time() {
    let (daemon, fake, _) = start_trading().await;
    for tf in ["M5", "M15", "H1", "H4", "D1"] {
        daemon.running(tf, true).await;
    }
    assert_eq!(fake.experts(), [true; 5]);
    daemon.stop_all().await;
    assert!(fake.experts().is_empty());
}

#[tokio::test]
async fn stops_all_even_when_one_hangs() {
    let (daemon, fake, _) = start_trading().await;
    let mut ids = Vec::new();
    for tf in ["M5", "M15", "H1", "H4", "D1"] {
        ids.push(daemon.running(tf, tf == "H1").await);
    }
    let sixth = daemon
        .send("POST", "/api/experts", &expert("M2", false))
        .await;
    assert_eq!(sixth.0, 409);
    fake.set(|t| {
        let mut charts = t.charts.iter();
        let hangs = charts.find(|(_, c)| c.period == "H1" && c.expert.is_some());
        t.hangs = Some(hangs.unwrap().0.clone());
    });
    let stopping = tokio::spawn({
        let http = daemon.http;
        let (app, bridge) = (daemon.app.clone(), daemon.bridge);
        async move { Daemon { app, bridge, http }.stop_all().await }
    });
    // The others do not wait for it.
    for id in [ids[0], ids[1], ids[3], ids[4]] {
        timeout(WAIT, daemon.until_expert(id, "stopped"))
            .await
            .unwrap();
    }
    assert_eq!(fake.experts(), [true]);
    let body = stopping.await.unwrap();
    let state = |id: u64| {
        let mut list = body.as_array().unwrap().iter();
        list.find(|e| e["id"] == id).unwrap()["state"].clone()
    };
    assert_eq!(
        (state(ids[0]), state(ids[2])),
        (json!("stopped"), json!("stopping"))
    );
    // The fake EA sends no beats, so the bridge is down by now.
    daemon.bridge_ea(&fake, true, true).await;
    // It still counts, and it ends as soon as the terminal can close it.
    let again = daemon
        .send("POST", "/api/experts", &expert("H1", false))
        .await;
    assert_eq!(again.0, 409);
    fake.set(|t| t.hangs = None);
    daemon.until_expert(ids[2], "stopped").await;
    assert!(fake.experts().is_empty());
}

#[tokio::test]
async fn goes_on_when_the_terminal_does_not_answer() {
    let (daemon, fake, _) = start_lab().await;
    let ids = [
        daemon.running("H1", false).await,
        daemon.running("H4", false).await,
    ];
    fake.fault("chart_close", Fault::Hangs);
    let started = std::time::Instant::now();
    let body = daemon.stop_all().await;
    assert!(started.elapsed() < Duration::from_secs(9));
    for at in [0, 1] {
        assert_eq!(body[at]["state"], "stopping");
    }
    fake.set(|t| t.faults.clear());
    for id in ids {
        daemon.until_expert(id, "stopped").await;
    }
    assert!(fake.experts().is_empty());
}

#[tokio::test]
async fn nothing_comes_back_after_a_restart() {
    let (daemon, fake, lab) = start_trading().await;
    let id = daemon.running("H1", true).await;
    // The files as a kill would leave them. The terminal still runs the EA.
    let (again, _) = join_with(&fake, true).await;
    let old = again.until_expert(id, "stopped").await;
    assert_eq!(
        (&old["reason"], &old["trade"]),
        (&json!("restart"), &json!(true))
    );
    assert_eq!(old["inputs"]["InpLots"], "0.2");
    timeout(WAIT, async {
        while !fake.experts().is_empty() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("an EA of nobody goes on");
    assert_eq!(fake.calls("chart_open"), 1);
    daemon.until_expert(id, "stopped").await;

    // An orderly end stops them before the terminal saves its charts.
    let id = daemon.running("H1", true).await;
    timeout(WAIT, lab.shutdown()).await.unwrap();
    assert!(fake.experts().is_empty());
    assert_eq!(daemon.expert(id).await["reason"], "restart");
    let body = expert("H1", false);
    assert_eq!(daemon.send("POST", "/api/experts", &body).await.0, 503);
}

#[tokio::test]
async fn an_expert_and_a_test_run_together() {
    let (daemon, fake, _) = start_lab().await;
    let (_, program) = daemon.upload("mine.ex5", "x").await;
    let own = program["id"].as_str().unwrap();
    let mut body = expert("H1", false);
    body["program"] = own.into();
    let (_, started) = daemon.send("POST", "/api/experts", &body).await;
    let id = started["id"].as_u64().unwrap();
    daemon.until_expert(id, "running").await;

    let path = daemon.start_test().await;
    assert_eq!(daemon.result(&path).await["state"], "done");
    assert_eq!((fake.experts().len(), fake.charts()), (1, 3));

    assert_eq!(daemon.upload("mine.ex5", "y").await.0, 409);
    let program = format!("/api/programs/{own}");
    assert_eq!(daemon.call("DELETE", &program, TOKEN, "").await.0, 409);
    daemon.stop_all().await;
    assert_eq!(daemon.upload("mine.ex5", "y").await.0, 201);
}
