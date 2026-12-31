//! The service from the outside: every request is sealed, the database is real,
//! and the gateway and the issuers are stand-ins.

#[path = "../common/mod.rs"]
mod common;
mod compaction;
mod computer;
mod deletion;
mod limits;
mod program;
mod proof;
mod runs;
mod search;
mod shares;
mod vaults;

use std::io::Write;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use aci_ohttp::OHTTP_GATEWAY_PATH;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chat_service::Config;
use common::{machine::Machine, *};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tokio::net::TcpListener;
use uuid::Uuid;

/// One instance and a signed-in device with a key.
async fn setup(pool: &PgPool) -> (Upstream, Instance, Device) {
    let upstream = upstream().await;
    let home = Instance::start(&upstream, pool).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    (upstream, home, device)
}

fn replies(upstream: &Upstream) -> usize {
    upstream.calls.lock().unwrap().replies.len()
}

async fn until(what: &str, mut happened: impl FnMut() -> bool) {
    let wait = async {
        while !happened() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let waited = tokio::time::timeout(PATIENCE, wait).await;
    assert!(waited.is_ok(), "this did not happen: {what}");
}

async fn until_saved(device: &Device, chat: &ChatOnDevice, reply: Uuid, word: &str) {
    let saved = async {
        while !chat.read(device, reply).await.to_string().contains(word) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let saved = tokio::time::timeout(PATIENCE, saved).await;
    saved.expect("the text is saved");
}

/// Ends those who ask again and again, none of whom got what they asked for.
fn still_wait(waiting: Vec<tokio::task::JoinHandle<()>>) {
    for waits in waiting {
        assert!(!waits.is_finished());
        waits.abort();
    }
}

#[sqlx::test(migrations = false)]
async fn moved_or_edited_ciphertext_fails(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run("quick", "Hello");
    device.put_run(run, &start).await;
    device.ended(run).await;
    let stored = chat.stored(&device, reply).await;
    assert!(chat.open(&stored).is_some());
    let mut elsewhere = stored.clone();
    elsewhere["id"] = json!(Uuid::now_v7());
    assert!(chat.open(&elsewhere).is_none());
    let mut older = stored.clone();
    older["revision"] = 1.into();
    assert!(chat.open(&older).is_none());

    // The operator edits the stored reply: the service refuses to go on with it.
    sqlx::query("update records set ciphertext = set_byte(ciphertext, 40, get_byte(ciphertext, 40) # 1) where id = $1")
        .bind(reply)
        .execute(&pool)
        .await
        .unwrap();
    let edited = chat.stored(&device, reply).await;
    assert!(chat.open(&edited).is_none());
    let mut next = start.clone();
    let store = &mut next["store"];
    store["new_chat"] = Value::Null;
    store["records"] = json!([]);
    store["reply"]["append"] = true.into();
    store["reply"]["base_revision"] = edited["revision"].clone();
    let refused = device.put_run(Uuid::now_v7(), &next).await;
    assert_eq!(refused.status, 400);

    // A message sealed for another place never becomes part of a chat.
    let (run, _, mut start) = ChatOnDevice::new(&device).first_run("quick", "Hello");
    start["store"]["records"][0]["id"] = json!(Uuid::now_v7());
    assert_eq!(device.put_run(run, &start).await.status, 400);
    assert_eq!(replies(&upstream), 1);
}

/// Of an older instance, for one.
#[sqlx::test(migrations = false)]
async fn a_change_whose_notice_says_nothing_is_still_seen(pool: PgPool) {
    let (_upstream, _home, laptop) = setup(&pool).await;
    let chat = ChatOnDevice::new(&laptop);
    let path = format!("/v1/chats/{}", chat.id);
    assert_eq!(laptop.put(&path, &chat.created()).await.status, 204);
    let seen = laptop.changes("").await["cursor"].clone();
    let waiting = {
        let (device, seen) = (laptop.clone(), seen.clone());
        tokio::spawn(async move { device.changes(&format!("after={seen}&wait=2")).await })
    };
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut change = pool.begin().await.unwrap();
    for change_of in [
        "vaults set seq = seq + 1 where id",
        "chats set seq = seq + 1 where vault_id",
    ] {
        let sql = sqlx::AssertSqlSafe(format!("update {change_of} = $1"));
        let done = sqlx::query(sql).bind(laptop.vault).execute(&mut *change);
        assert_eq!(done.await.unwrap().rows_affected(), 1);
    }
    sqlx::query("select pg_notify('chat_vault_changed', $1)")
        .bind(laptop.vault.to_string())
        .execute(&mut *change)
        .await
        .unwrap();
    change.commit().await.unwrap();
    // Who asks now sees it at once, and who waits when the wait is over.
    let now = laptop.changes(&format!("after={seen}")).await;
    assert_eq!(now["chats"][0]["id"], chat.id.to_string());
    assert!(!waiting.is_finished());
    assert_eq!(waiting.await.unwrap(), now);
}

#[sqlx::test(migrations = false)]
async fn two_devices_converge(pool: PgPool) {
    let (upstream, _home, laptop) = setup(&pool).await;
    let elsewhere = Instance::start(&upstream, &pool).await;
    let phone = laptop.at(elsewhere.address).await;
    let chat = ChatOnDevice::new(&laptop);
    let chat_path = format!("/v1/chats/{}", chat.id);
    let summary = format!("{chat_path}/records/{}", chat.id);
    let write = |revision: i64, title: &str| json!({ "revision": revision, "ciphertext": chat.seal(chat.id, revision, &json!({ "title": title })) });

    // The phone waits at the other instance and hears of the new chat at once. More
    // pages may wait than requests may be at work.
    let wait = |device: &Device| {
        let device = device.clone();
        tokio::spawn(async move { device.changes("wait=50").await })
    };
    let waiting = wait(&phone);
    let mut pages = Vec::new();
    for _ in 0..5 {
        pages.push(wait(&laptop));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(laptop.put(&chat_path, &chat.created()).await.status, 204);
    let heard = tokio::time::timeout(PATIENCE, waiting)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(heard["chats"][0]["id"], chat.id.to_string());
    for page in pages {
        assert_eq!(page.await.unwrap(), heard);
    }

    // Both write the same revision: one is told, merges and writes the next.
    let (first, second) = (write(1, "laptop"), write(1, "phone"));
    let (a, b) = tokio::join!(laptop.put(&summary, &first), phone.put(&summary, &second));
    let mut statuses = [a.status, b.status];
    statuses.sort_unstable();
    assert_eq!(statuses, [204, 409]);
    let refusal = if a.status == 409 { a } else { b }.json().await;
    assert!(chat.open(&refusal["current"]).is_some());
    assert_eq!(phone.put(&summary, &write(2, "merged")).await.status, 204);
    let (seen, also) = (laptop.changes("").await, phone.changes("").await);
    assert_eq!(seen, also);
    assert_eq!(chat.open(&seen["records"][0]).unwrap()["title"], "merged");

    // A deletion on one device reaches the other and leaves no content.
    let blob = format!("{chat_path}/blobs/{}", Uuid::now_v7());
    assert_eq!(laptop.send("PUT", &blob, b"sealed image").await.status, 204);
    assert_eq!(phone.get(&blob).await.bytes().await, b"sealed image");
    // A client that knows how gets it with zeros after it.
    let mut message = phone.message("GET", &blob, b"", SystemTime::now());
    message.put_header("accept-padding", "?1");
    let (sealed, request) = phone.seal_message(&message).await;
    let answer = Device::open(phone.post(sealed).await, &request).await;
    assert_eq!(answer.fields["content-size"], "12");
    let mut padded = b"sealed image".to_vec();
    padded.resize(4096, 0);
    assert_eq!(answer.bytes().await, padded);
    assert_eq!(laptop.send("DELETE", &chat_path, b"").await.status, 204);
    let after = phone.changes(&format!("after={}", seen["cursor"])).await;
    assert_eq!(after["chats"][0]["deleted"], true);
    assert!(after["chats"][0].get("wrapped_key").is_none());
    let left: i64 = sqlx::query_scalar(
        "select (select count(*) from records) + (select count(*) from blobs) + (select sum(stored_bytes)::bigint from vaults)
           - (select sum(octet_length(wrapped)) from key_wraps)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0);
    assert_eq!(phone.put(&summary, &write(3, "back")).await.status, 404);
    assert_eq!(phone.put(&chat_path, &chat.created()).await.status, 409);
}

#[sqlx::test(migrations = false)]
async fn small_answers_have_one_size(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let chat = format!("/v1/chats/{}", Uuid::now_v7());
    let created = ChatOnDevice::new(&device).created().to_string();
    let now = SystemTime::now();
    let mut sizes = Vec::new();
    for (method, path, body, date, status) in [
        ("GET", "/v1/vault", "", now, 200),
        ("PUT", &chat, &*created, now, 204),
        ("GET", "/v1/unknown", "", now, 404),
        ("GET", "/v1/vault", "", SystemTime::UNIX_EPOCH, 400),
    ] {
        let mut sizes_of = async |zeros: usize| {
            let mut plain = Vec::new();
            let message = device.message(method, path, body.as_bytes(), date);
            message
                .write_bhttp(bhttp::Mode::KnownLength, &mut plain)
                .unwrap();
            plain.resize(plain.len() + zeros, 0);
            let (sealed, request) = device.seal_plain(&plain).await;
            let answer = device.post(sealed).await.bytes().await.unwrap();
            sizes.push(answer.len());
            let answer = axum::http::Response::new(answer);
            let answer = Device::open(answer.into(), &request).await;
            assert_eq!(answer.status, status, "{method} {path}");
        };
        sizes_of(0).await;
        // Requests may have zeros after them too.
        sizes_of(5000).await;
    }
    assert!(sizes.iter().all(|size| *size == sizes[0]), "{sizes:?}");
}

/// Starts a run without a chat. Its id, and the status and kind of the answer.
async fn start(device: &Device, model: &str) -> (Uuid, u16, Value) {
    let content = json!([{ "role": "user", "content": "Hello" }]);
    let run = Uuid::now_v7();
    let start = json!({ "model": model, "messages": content });
    let answer = device.put_run(run, &start).await;
    let status = answer.status;
    (run, status, answer.json().await["error"]["kind"].clone())
}

/// Whoever has a sign-in key, and nothing else of its user.
fn thief_of(device: &Device) -> Device {
    device.with_key(None, 1)
}

#[sqlx::test(migrations = false)]
async fn a_recording_comes_back_as_text(pool: PgPool) {
    let (upstream, home, device) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    let transcription = &features["transcription"];
    assert_eq!(transcription["model"], "speech");
    // It may hold anything, also what looks like the end of a form.
    let mut recording = b"\r\n--\r\n\0".repeat(2 << 20);
    recording.truncate(transcription["maxBytes"].as_u64().unwrap() as usize);
    let answer = device
        .transcribe("?language=de", "Audio/WebM;codecs=opus", &recording)
        .await;
    assert_eq!(answer.status, 200);
    let answer = answer.json().await;
    assert_eq!(answer["text"], "A planted sentence.");
    assert_eq!(answer["seconds"], 3);
    // The client finds the report behind the receipt.
    let keyset = &answer["receipt"]["workload_keyset_digest"];
    let path = format!("/v1/gateway-reports/{}", keyset.as_str().unwrap());
    let kept = device.get(&path).await.json().await;
    assert_eq!(&kept["report"]["workload_keyset_digest"], keyset);
    assert_eq!(kept["nonce"].as_str().unwrap().len(), 64);
    let unknown = device.get("/v1/gateway-reports/sha256:00").await;
    assert_eq!(unknown.status, 404);
    let field = |name: &str, value: &str| (name.to_owned(), value.to_owned());
    let heard = common::Recording {
        fields: vec![field("model", "speech"), field("language", "de")],
        file_name: "recording.webm".into(),
        media_type: "audio/webm".into(),
        content: recording.clone().into(),
    };
    assert_eq!(
        std::mem::take(&mut upstream.calls.lock().unwrap().recordings),
        [heard]
    );

    recording.push(0);
    for (query, media_type, recording, kind) in [
        ("", "audio/webm", &recording[..], "tooLarge"),
        ("", "audio/webm", b"", "invalidRequest"),
        ("", "video/webm", b"1", "invalidRequest"),
        ("?language=de-CH", "audio/webm", b"1", "invalidRequest"),
        ("?prompt=x", "audio/webm", b"1", "invalidRequest"),
    ] {
        let refused = device.transcribe(query, media_type, recording).await;
        assert_eq!(refused.json().await["error"]["kind"], kind);
    }
    let without = |config: &mut Config| config.transcription_model = None;
    let without = Instance::start_with(&upstream, &pool, without).await;
    let elsewhere = device.at(without.address).await;
    let features = elsewhere.get("/v1/features").await.json().await;
    assert!(features.get("transcription").is_none());
    let refused = elsewhere.transcribe("", "audio/webm", b"1").await;
    assert_eq!(refused.status, 404);

    // A gateway that does not say that it obeys the demand gets no recording.
    upstream.shown.lock().unwrap().obeys_header_at.clear();
    drop(home);
    let home = Instance::start(&upstream, &pool).await;
    let device = device.at(home.address).await;
    let refused = device.transcribe("", "audio/webm", b"1").await;
    assert_eq!(refused.json().await["error"]["kind"], "verification");
    assert_eq!(device.get("/v1/models").await.status, 200);
    assert!(upstream.calls.lock().unwrap().recordings.is_empty());
}

#[sqlx::test(migrations = false)]
async fn a_sealed_request_is_served_once_and_nothing_is_served_unsealed(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let now = SystemTime::now();
    let (sealed, request) = device.seal("GET", "/v1/vaults", b"", now).await;
    let first = Device::open(device.post(sealed.clone()).await, &request).await;
    assert_eq!(first.status, 200);
    let again = Device::open(device.post(sealed.clone()).await, &request).await;
    assert_eq!(again.status, 409);

    let old = now - Duration::from_secs(400);
    let (late, request) = device.seal("GET", "/v1/vaults", b"", old).await;
    assert_eq!(
        Device::open(device.post(late).await, &request).await.status,
        400
    );

    // Another instance has another key.
    let elsewhere = Instance::start(&upstream, &pool).await;
    let other = device.at(elsewhere.address).await;
    let refused = other.post(sealed).await;
    assert_eq!(refused.status(), 400);
    assert!(refused.text().await.unwrap().contains("#ohttp-key"));

    // A head that would take many times its size to read.
    for (fields, status) in [(90, 200), (1000, 400)] {
        let mut message = bhttp::Message::request(
            b"GET".to_vec(),
            b"https".to_vec(),
            device.instance.split_once("://").unwrap().1.into(),
            format!("/v1/aci/attestation?nonce={}", "ab".repeat(32)).into(),
        );
        message.put_header("date", httpdate::fmt_http_date(SystemTime::now()));
        for _ in 0..fields {
            message.put_header("x", "");
        }
        let (sealed, request) = device.seal_message(&message).await;
        let answer = Device::open(device.post(sealed).await, &request).await;
        assert_eq!(answer.status, status);
    }

    let plain = reqwest::Client::builder().no_proxy().build().unwrap();
    let unsealed = plain
        .get(format!("{}/v1/vaults", device.instance))
        .bearer_auth("sk-alice")
        .header("x-issuer", "redpill");
    assert_eq!(unsealed.send().await.unwrap().status(), 404);
}

#[sqlx::test(migrations = false)]
async fn a_browser_may_send_sealed_requests_from_our_pages_only(pool: PgPool) {
    let ours = "https://chat.example.com";
    let upstream = upstream().await;
    let instance = Instance::start_with(&upstream, &pool, |config| {
        config.origins = vec![ours.parse().unwrap()];
    })
    .await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (origin, allowed) in [(ours, true), ("https://example.org", false)] {
        let answer = client
            .request(
                reqwest::Method::OPTIONS,
                format!("http://{}{OHTTP_GATEWAY_PATH}", instance.address),
            )
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type,incremental")
            .send()
            .await
            .unwrap();
        let headers = answer.headers();
        assert_eq!(headers.contains_key("access-control-allow-origin"), allowed);
        let sent = headers["access-control-allow-headers"].to_str().unwrap();
        assert_eq!(sent, "content-type,incremental");
    }
}

#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl Write for Lines {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Everything any part of the process logs, at the finest level.
fn logged() -> Lines {
    static LINES: OnceLock<Lines> = OnceLock::new();
    LINES
        .get_or_init(|| {
            let lines = Lines::default();
            let writer = lines.clone();
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_writer(move || writer.clone())
                .init();
            lines
        })
        .clone()
}

#[sqlx::test(migrations = false)]
async fn no_content_reaches_the_logs_or_the_database(pool: PgPool) {
    let logged = logged();
    let (_, _home, device) = setup(&pool).await;
    let device = Device::new(&device.instance, "redpill", "sk-planted-credential").await;
    device.make_vault().await;
    let chat = ChatOnDevice::new(&device);
    let (run, _, start) = chat.first_run("quick", "a planted question");
    device.put_run(run, &start).await;
    device.ended(run).await;
    // A temporary chat, and requests that fail.
    let temporary = Uuid::now_v7();
    let mut secret = start.clone();
    secret.as_object_mut().unwrap().remove("store");
    assert_eq!(device.put_run(temporary, &secret).await.status, 201);
    let events = device.follow(temporary, 0).await.events().await;
    assert!(events.last().unwrap()["event"].get("revision").is_none());
    let bad = json!({ "model": 1, "messages": "a planted question" });
    let refused = device.put_run(Uuid::now_v7(), &bad).await;
    assert!(!refused.json().await.to_string().contains("planted"));

    let mut stored = String::new();
    for table in [
        "vaults",
        "key_wraps",
        "chats",
        "records",
        "blobs",
        "runs",
        "shares",
    ] {
        let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select t::text from {table} t"
        )))
        .fetch_all(&pool)
        .await
        .unwrap();
        stored += &rows.join("\n");
    }
    assert!(stored.contains(&run.to_string()), "the rows were read");
    let logs = String::from_utf8(logged.0.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("/v1/runs/{run}/events"), "the log was read");
    let secrets = [
        b"planted question".as_slice(),
        b"planted title",
        b"word1 word2",
        b"sk-planted-credential",
        &chat.key,
        &device.access_secret().unwrap(),
    ];
    for secret in secrets {
        for form in [
            String::from_utf8_lossy(secret).into_owned(),
            hex::encode(secret),
            BASE64.encode(secret),
        ] {
            assert!(!stored.contains(&form), "stored: {form}");
            assert!(!logs.contains(&form), "logged: {form}");
        }
    }
}
