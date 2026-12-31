//! What the instance proves, and what a gateway must prove before anything is sent.

#[path = "../../../../apps/desktop/aci-client/tests/list_host/mod.rs"]
#[rustfmt::skip]
#[allow(dead_code, reason = "aci-client's own tests need the rest")]
mod list_host;

use aci_client::aci::types::AttestationReport;
use aci_client::aci::verifier::{
    AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, QuoteSource, appraise_report,
};
use chat_service::{GatewayRelease, QuoteCheck, ReleaseSource, StartError};
use list_host::{Edition, Host};

use crate::*;

/// Starts an instance in this test's own runtime.
async fn serve_here(upstream: &Upstream, pool: &PgPool) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = config(listener.local_addr().unwrap(), upstream, quick_timing());
    serve(listener, config, database(pool)).await
}

#[sqlx::test(migrations = false)]
async fn an_instance_proves_the_key_it_opens_requests_with(pool: PgPool) {
    let upstream = upstream().await;
    let address = serve_here(&upstream, &pool).await;
    let http = reqwest::Client::new();
    let ask = async |nonce: &str| {
        let url = format!("http://{address}/v1/aci/attestation?nonce={nonce}");
        http.get(url).send().await.unwrap()
    };
    let nonce = "ab".repeat(32);
    // Clients ask inside the seal, and others from outside.
    let stranger = Device::stranger(address, "redpill", "sk-nobody").await;
    let sealed = stranger
        .get(&format!("/v1/aci/attestation?nonce={nonce}"))
        .await;
    assert_eq!(sealed.status, 200);
    let sealed: AttestationReport = serde_json::from_value(sealed.json().await).unwrap();
    let report: AttestationReport = ask(&nonce).await.json().await.unwrap();
    assert_eq!(sealed.workload_keyset_digest, report.workload_keyset_digest);
    let check = async |nonce: &str, program: &str| {
        let accepted = [hex::encode(Sha256::digest(program))];
        let appraisal = appraise_report(AppraisalInputs {
            report: &report,
            nonce: Some(nonce),
            now_secs: SystemTime::UNIX_EPOCH.elapsed().unwrap().as_secs(),
            expiry_waived: false,
            quote: QuoteSource::Offline { reason: "test" },
            accepted_composes: &accepted,
            accepted_releases: None,
            custody: CustodyEvidence::NotConfigured { reason: "test" },
            channel: ChannelEvidence::Unobservable { reason: "test" },
            explain: false,
        });
        let appraisal = appraisal.await.unwrap();
        let passed = |id| appraisal.results.iter().any(|r| r.id == id && r.passed());
        let all = [CheckId::Binding, CheckId::Expiry, CheckId::Provenance];
        (all.map(passed), appraisal.identity)
    };
    let (passed, identity) = check(&nonce, "chat").await;
    assert_eq!(passed, [true; 3]);
    let proven = &identity.unwrap().keyset.e2ee_public_keys;
    let keys = http.get(format!("http://{address}/.well-known/ohttp-gateway"));
    let keys = keys.send().await.unwrap().bytes().await.unwrap();
    assert_eq!(proven.len(), 1);
    assert_eq!(proven[0].public_key_hex, hex::encode(&keys[2..]));
    // Neither another question nor another program.
    assert!(!check(&"cd".repeat(32), "chat").await.0[0]);
    assert!(!check(&nonce, "other").await.0[2]);
    assert_eq!(ask("short").await.status(), 400);
    let instances = http.get(format!("http://{address}/v1/instances"));
    let instances: Value = instances.send().await.unwrap().json().await.unwrap();
    assert_eq!(instances["instances"][0]["accepting"], true);
}

#[sqlx::test(migrations = false)]
async fn a_machine_that_cannot_prove_itself_serves_nobody(pool: PgPool) {
    let upstream = upstream().await;
    let mut config = config(upstream.address, &upstream, quick_timing());
    config.guest = "/nowhere.sock".into();
    let refused = chat_service::start(config, database(&pool)).await;
    assert!(matches!(refused, Err(StartError::Guest(_))));
}

/// What a new instance with these releases answers when asked for its models.
async fn models_with(upstream: &Upstream, pool: &PgPool, releases: ReleaseSource) -> u16 {
    let instance = Instance::start_with(upstream, pool, |config| config.releases = releases).await;
    let device = Device::new(instance.address, "redpill", "sk-alice").await;
    device.get("/v1/models").await.status
}

#[sqlx::test(migrations = false)]
async fn a_gateway_that_no_release_lists_is_not_used(pool: PgPool) {
    let upstream = upstream().await;
    let mut elsewhere: Value = serde_json::from_slice(&measurements(0)).unwrap();
    let key = elsewhere["tls"]["127.0.0.1"].take();
    elsewhere["tls"] = json!({ "gateway.example.com": key });
    let elsewhere = GatewayRelease::parse(elsewhere.to_string().as_bytes()).unwrap();
    let elsewhere = ReleaseSource::Fixed(vec![elsewhere]);
    assert_eq!(models_with(&upstream, &pool, elsewhere).await, 502);
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
}

#[sqlx::test(migrations = false)]
async fn only_releases_on_a_list_that_holds_are_accepted(pool: PgPool) {
    let upstream = upstream().await;
    let host = Host::new().await;
    let release = measurements(0);
    let listed = [("gateway-stable.json", &release[..])];
    let models =
        async || models_with(&upstream, &pool, ReleaseSource::List(host.list.clone())).await;
    // No list at all, one that is out of date, and one by a single holder.
    assert_eq!(models().await, 502);
    let editions = [("timestamp", &[1, 2][..]), ("", &[1])];
    for (expired, by) in editions {
        host.publish(Edition {
            entries: &listed,
            expired,
            by,
            ..Edition::default()
        });
        assert_eq!(models().await, 502);
    }
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
    host.publish(Edition {
        version: 2,
        entries: &listed,
        ..Edition::default()
    });
    assert_eq!(models().await, 200);
    // The host is down when an instance starts: the saved list bridges that.
    let files = std::mem::take(&mut *host.files.lock().unwrap());
    assert_eq!(models().await, 200);
    *host.files.lock().unwrap() = files;
    // Withdrawn.
    host.publish(Edition {
        version: 3,
        entries: &[],
        ..Edition::default()
    });
    assert_eq!(models().await, 502);
}

#[sqlx::test(migrations = false)]
async fn nothing_is_sent_to_a_gateway_that_does_not_prove_itself(pool: PgPool) {
    let logged = logged();
    let upstream = upstream().await;
    let good = || Shown::new(Machine::running("gateway"));
    let cases = [
        ("another program", Shown::new(Machine::running("other"))),
        (
            "a TLS key of no release",
            Shown {
                key: 2,
                names: 2,
                ..good()
            },
        ),
        ("somebody else with its report", Shown { key: 2, ..good() }),
        (
            "an old report",
            Shown {
                nonce: Some("ab".repeat(32)),
                ..good()
            },
        ),
        (
            "an expired one",
            Shown {
                not_after: 1,
                ..good()
            },
        ),
        (
            "another OS",
            Shown::new(Machine::running("gateway").with_other_boot()),
        ),
        (
            "an edited log",
            Shown::new(Machine::running("gateway").with_edited_log()),
        ),
        (
            "a list of models that it has not confirmed since it started",
            Shown {
                list_verified_at: None,
                ..good()
            },
        ),
        (
            "one that it confirmed long ago",
            Shown {
                list_verified_at: Some(now() - 25 * 60 * 60),
                ..good()
            },
        ),
    ];
    for (case, shown) in cases {
        *upstream.shown.lock().unwrap() = shown;
        let instance = Instance::start(&upstream, &pool).await;
        let device = Device::new(instance.address, "redpill", "sk-alice").await;
        // The cases share a vault, which only the first one makes.
        device.try_vault().await;
        let models = device.get("/v1/models").await;
        assert_eq!(models.status, 502, "{case}");
        assert_eq!(models.json().await["error"]["kind"], "verification");
        let start =
            json!({ "model": "quick", "messages": [{ "role": "user", "content": "Hello" }] });
        let run = Uuid::now_v7();
        device.put_run(run, &start).await;
        let ended = device.ended(run).await;
        assert_eq!(ended["error"], "verification", "{case}");
        assert_eq!(upstream.calls.lock().unwrap().heard, 0, "{case}");
    }
    // The old report is refused for its nonce, and not only for what follows.
    let logs = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("Binding: "));
}

#[sqlx::test(migrations = false)]
async fn only_a_model_that_the_gateway_holds_to_its_list_gets_a_prompt(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let models = device.get("/v1/models").await.json().await;
    let entry = |id: &str| json!({ "id": id, "context_length": 1000 });
    let models = models["data"].as_array().unwrap();
    assert_eq!(models[..2], [entry("Quick"), entry("slow")]);
    let is_named = |id| models.iter().any(|model| model["id"] == id);
    assert!(!is_named("optional") && !is_named("unlisted"));
    for model in ["unlisted", "optional"] {
        let (run, status, _) = start(&device, model).await;
        assert_eq!(status, 201);
        assert_eq!(device.ended(run).await["error"], "modelUnavailable");
    }
    assert!(upstream.calls.lock().unwrap().replies.is_empty());
}

#[sqlx::test(migrations = false)]
async fn a_receipt_that_names_another_model_proves_nothing(pool: PgPool) {
    let (_, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("strayed", "Hello");
    device.put_run(run, &start).await;
    assert_eq!(device.ended(run).await["state"], "done");
    let stored = chat.read(&device, reply).await;
    assert_eq!(text_of(&stored), words(5));
    assert!(stored["responses"][0].get("receipt").is_none());
}

#[sqlx::test(migrations = false)]
async fn a_receipt_is_kept_when_the_report_behind_it_comes_late(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, mut start) = chat.first_run("slow", "Hello");
    start["title"] = false.into();
    assert_eq!(device.put_run(run, &start).await.status, 201);
    until("the model is called", || replies(&upstream) == 1).await;
    // Another replica signs the receipt, with a keyset of its own.
    {
        let mut shown = upstream.shown.lock().unwrap();
        shown.not_after -= 1;
        shown.reports_late = true;
    }
    assert_eq!(device.ended(run).await["state"], "done");
    let stored = chat.read(&device, reply).await;
    let digest = &stored["responses"][0]["receipt"]["workload_keyset_digest"];
    let path = format!("/v1/gateway-reports/{}", digest.as_str().unwrap());
    assert_eq!(device.get(&path).await.status, 404);
    upstream.shown.lock().unwrap().reports_late = false;
    let learned = async {
        while device.get(&path).await.status != 200 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let learned = tokio::time::timeout(PATIENCE, learned).await;
    learned.expect("the report is kept");
}

#[sqlx::test(migrations = false)]
async fn a_quote_that_no_hardware_signed_is_refused(pool: PgPool) {
    let upstream = upstream().await;
    let vendor = |config: &mut Config| config.quotes = QuoteCheck::Vendor;
    let instance = Instance::start_with(&upstream, &pool, vendor).await;
    let device = Device::new(instance.address, "redpill", "sk-alice").await;
    let models = device.get("/v1/models").await;
    assert_eq!(models.json().await["error"]["kind"], "verification");
    assert_eq!(upstream.calls.lock().unwrap().heard, 0);
}

#[sqlx::test(migrations = false)]
async fn a_gateway_with_a_new_key_proves_itself_again(pool: PgPool) {
    let upstream = upstream().await;
    let address = serve_here(&upstream, &pool).await;
    let device = Device::new(address, "redpill", "sk-alice").await;
    assert_eq!(device.get("/v1/models").await.status, 200);
    *upstream.shown.lock().unwrap() = Shown {
        key: 1,
        names: 1,
        ..Shown::new(Machine::running("gateway"))
    };
    assert_eq!(device.get("/v1/models").await.status, 200);
    // Somebody in between has another key, and can only pass its reports on.
    upstream.shown.lock().unwrap().key = 2;
    assert_eq!(device.get("/v1/models").await.status, 502);
    assert_eq!(upstream.calls.lock().unwrap().heard, 2);
}
