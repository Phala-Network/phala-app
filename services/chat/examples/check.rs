//! Checks a running instance from outside, on real hardware.
//!
//! `cargo run --example check -- <https://instance> <compose hash> <file>`
//! verifies its report up to Intel's root, sees that a wrong nonce and a wrong
//! release are refused, times its quotes, and writes the sealing key to the
//! file. After a restart, `--restarted` as a fourth argument sees that the key is
//! not the one in the file any more, and that the old one opens nothing.
//!
//! With the key of a RedPill sign-in on standard input (not an API key) it also
//! has one short reply made, and reads it.

#[path = "../tests/common/mod.rs"]
mod common;

use std::io::{IsTerminal, Read};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use aci_client::aci::types::AttestationReport;
use aci_client::aci::verifier::{
    AppraisalInputs, ChannelEvidence, CheckId, CustodyEvidence, DEFAULT_PCCS_URL, QuoteSource,
    appraise_report,
};
use common::{ChatOnDevice, Device};
use futures_util::future::try_join_all;
use serde_json::Value;

type Failure = Box<dyn std::error::Error>;

static FAILED: AtomicUsize = AtomicUsize::new(0);

/// Prints whether it holds, and goes on: the rest is worth knowing too.
fn expect(what: &str, holds: bool) {
    println!("{} {what}", if holds { "ok  " } else { "FAIL" });
    FAILED.fetch_add(usize::from(!holds), Ordering::Relaxed);
}

fn nonce() -> Result<String, Failure> {
    let mut nonce = [0; 32];
    getrandom::fill(&mut nonce)?;
    Ok(hex::encode(nonce))
}

struct Instance {
    http: reqwest::Client,
    url: String,
}

impl Instance {
    /// A report, and how long it took.
    async fn report(&self, nonce: &str) -> Result<(Value, Duration), Failure> {
        let began = Instant::now();
        let url = format!("{}/v1/aci/attestation?nonce={nonce}", self.url);
        let answer = self.http.get(url).send().await?.error_for_status()?;
        Ok((answer.json().await?, began.elapsed()))
    }

    async fn sealing_key(&self) -> Result<Vec<u8>, Failure> {
        let url = format!("{}/.well-known/ohttp-gateway", self.url);
        let answer = self.http.get(url).send().await?.error_for_status()?;
        Ok(answer.bytes().await?[2..].to_vec())
    }
}

/// The checks that pass, and the sealing keys of the keyset.
async fn verify(
    report: &Value,
    nonce: &str,
    compose: &str,
    print: bool,
) -> Result<(Vec<CheckId>, Vec<String>), Failure> {
    let report: AttestationReport = serde_json::from_value(report.clone())?;
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?;
    let appraisal = appraise_report(AppraisalInputs {
        report: &report,
        nonce: Some(nonce),
        now_secs: now.as_secs(),
        expiry_waived: false,
        quote: QuoteSource::Online {
            pccs_url: DEFAULT_PCCS_URL,
        },
        accepted_composes: &[compose.to_owned()],
        accepted_releases: None,
        custody: CustodyEvidence::NotConfigured {
            reason: "the service has no lasting key",
        },
        channel: ChannelEvidence::Unobservable {
            reason: "requests are sealed to the instance itself",
        },
        explain: false,
    })
    .await?;
    if print {
        for result in &appraisal.results {
            println!("       {:?}: {}", result.id, result.detail);
        }
    }
    let passed = appraisal.results.iter().filter(|result| result.passed());
    let keys = appraisal.identity.map(|identity| {
        let keys = identity.keyset.e2ee_public_keys.into_iter();
        keys.map(|key| key.public_key_hex).collect()
    });
    Ok((passed.map(|r| r.id).collect(), keys.unwrap_or_default()))
}

#[tokio::main]
async fn main() -> Result<(), Failure> {
    let mut args = std::env::args().skip(1);
    let (Some(url), Some(compose), Some(file)) = (args.next(), args.next(), args.next()) else {
        return Err("usage: check <https://instance> <compose hash> <file> [--restarted]".into());
    };
    let restarted = match args.next().as_deref() {
        None => false,
        Some("--restarted") => true,
        Some(other) => return Err(format!("unknown argument {other}").into()),
    };
    let instance = Instance {
        http: reqwest::Client::builder().no_proxy().build()?,
        url: url.trim_end_matches('/').to_owned(),
    };
    let file = Path::new(&file);

    println!("1. The report");
    let asked = nonce()?;
    let (report, _) = instance.report(&asked).await?;
    std::fs::write(
        file.with_extension("report.json"),
        serde_json::to_vec(&serde_json::json!({ "nonce": asked, "report": report }))?,
    )?;
    let needed = [
        CheckId::Quote,
        CheckId::Binding,
        CheckId::Expiry,
        CheckId::Provenance,
    ];
    let (passed, proven) = verify(&report, &asked, &compose, true).await?;
    expect(
        "it holds, up to Intel's root",
        needed.iter().all(|id| passed.contains(id)),
    );
    let key = instance.sealing_key().await?;
    expect(
        "it proves the key that requests are sealed to",
        proven == [hex::encode(&key)],
    );

    println!("2. What must be refused");
    let (passed, _) = verify(&report, &nonce()?, &compose, false).await?;
    expect("another nonce", !passed.contains(&CheckId::Binding));
    let (passed, _) = verify(&report, &asked, &"00".repeat(32), false).await?;
    expect("another release", !passed.contains(&CheckId::Provenance));

    println!("3. The time of quotes, the way to the instance included");
    for at_once in [1, 4, 12] {
        let nonces = (0..at_once)
            .map(|_| nonce())
            .collect::<Result<Vec<_>, _>>()?;
        let reports = try_join_all(nonces.iter().map(|nonce| instance.report(nonce))).await?;
        let mut times: Vec<_> = reports.into_iter().map(|(_, time)| time).collect();
        times.sort_unstable();
        println!(
            "       {at_once:2} at once: {:?} to {:?}",
            times[0],
            times[at_once - 1]
        );
    }

    println!("4. A restart");
    if restarted {
        let old = std::fs::read(file)?;
        expect("the sealing key is new", old != key);
        let device = Device::stranger(&instance.url, "redpill", "none").await;
        let (sealed, _) = device
            .with_config(old)
            .seal("GET", "/v1/session", b"", SystemTime::now())
            .await;
        let refused = device.post(sealed).await.status();
        expect("a request sealed to the old key is refused", refused == 400);
    } else {
        println!("       Restart the instance, then run this again with --restarted.");
    }
    std::fs::write(file, &key)?;

    let mut credential = String::new();
    if !std::io::stdin().is_terminal() {
        std::io::stdin().read_to_string(&mut credential)?;
    }
    if !credential.trim().is_empty() {
        println!("5. A reply");
        reply(&instance.url, credential.trim()).await?;
    }
    match FAILED.load(Ordering::Relaxed) {
        0 => println!("All of it holds."),
        failed => return Err(format!("{failed} of these do not hold").into()),
    }
    Ok(())
}

/// Starts a run, leaves, comes back and reads the reply.
/// The key of this account comes from its sign-in key: use a test account.
async fn reply(url: &str, credential: &str) -> Result<(), Failure> {
    let device = Device::new(url, "redpill", credential).await;
    let models = device.get("/v1/models").await;
    expect(
        "the gateway proved itself to the instance",
        models.status == 200,
    );
    let models = models.json().await;
    let model = models["data"][0]["id"]
        .as_str()
        .ok_or("no model")?
        .to_owned();
    // Again from an earlier time, if this is the second one.
    device.put("/v1/keys/1", &device.first_key()).await;
    let chat = ChatOnDevice::new(&device);
    let (run, reply, start) = chat.first_run(&model, "Say hello.");
    let started = device.put(&format!("/v1/runs/{run}"), &start).await;
    expect("a run starts, and the client leaves", started.status == 201);
    let mut state = Value::Null;
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let run = device.get(&format!("/v1/runs/{run}")).await.json().await;
        state = run["state"].clone();
        if state != "running" {
            break;
        }
    }
    expect("the run ends by itself", state == "done");
    let text = common::text_of(&chat.read(&device, reply).await);
    expect(
        "the stored reply opens with the chat's key",
        !text.is_empty(),
    );
    Ok(())
}
