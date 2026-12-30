//! A signed release list for tests: three holders, two of whom must sign, and CI.
//! The chat service's tests use it too.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use aci_client::aci::release_list::ReleaseList;
use axum::http::{StatusCode, Uri};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sigstore_tuf::canonical_json::to_canonical_bytes;

/// Two real releases of the gateway.
pub const STABLE: &[u8] =
    include_bytes!("../../src/aci/verifier/fixtures/releases/gateway-stable-2026-12-24.json");
pub const RAPID: &[u8] =
    include_bytes!("../../src/aci/verifier/fixtures/releases/gateway-rapid-2026-12-29.json");
pub const HOLDERS: [u8; 3] = [1, 2, 3];
pub const CI: u8 = 9;
const FORBIDDEN: &[u8] = b"forbidden";

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// The key of a person, or of CI: `(id, key)`.
fn key(of: u8) -> (String, SigningKey) {
    (format!("key-{of}"), SigningKey::from_bytes(&[of; 32]))
}

fn sign(signed: Value, by: &[u8]) -> Vec<u8> {
    let message = to_canonical_bytes(&signed).unwrap();
    let signature = |of: &u8| {
        let (id, key) = key(*of);
        json!({ "keyid": id, "sig": hex::encode(key.sign(&message).to_bytes()) })
    };
    let signatures: Vec<_> = by.iter().map(signature).collect();
    serde_json::to_vec(&json!({ "signatures": signatures, "signed": signed })).unwrap()
}

pub fn root(version: u64, holders: [u8; 3], expires: &str, by: &[u8]) -> Vec<u8> {
    let public = |of: u8| {
        let (id, key) = key(of);
        let public = hex::encode(key.verifying_key().to_bytes());
        let key =
            json!({ "keytype": "ed25519", "scheme": "ed25519", "keyval": { "public": public } });
        (id, key)
    };
    let keys: BTreeMap<_, _> = holders.into_iter().chain([CI]).map(public).collect();
    let people = json!({ "keyids": holders.map(|of| key(of).0), "threshold": 2 });
    let ci = json!({ "keyids": [key(CI).0], "threshold": 1 });
    let signed = json!({
        "_type": "root", "spec_version": "1.0.31", "version": version, "expires": expires,
        "consistent_snapshot": true, "keys": keys,
        "roles": { "root": people, "targets": people, "snapshot": ci, "timestamp": ci },
    });
    sign(signed, by)
}

/// One state of the list.
pub struct Edition<'a> {
    pub version: u64,
    /// By how much the versions that CI signs alone are ahead of that.
    pub ahead: u64,
    pub entries: &'a [(&'a str, &'a [u8])],
    /// Who signed the entries.
    pub by: &'a [u8],
    /// The role that is out of date.
    pub expired: &'a str,
}

impl Default for Edition<'_> {
    fn default() -> Self {
        Self {
            version: 1,
            ahead: 0,
            entries: &[
                ("gateway-stable.json", STABLE),
                ("gateway-rapid.json", RAPID),
            ],
            by: &[1, 2],
            expired: "",
        }
    }
}

pub struct Host {
    pub files: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    pub list: ReleaseList,
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.list.state);
    }
}

impl Host {
    pub async fn new() -> Self {
        let files = Arc::new(Mutex::new(BTreeMap::<String, Vec<u8>>::new()));
        let served = files.clone();
        let router = axum::Router::new().fallback(move |uri: Uri| async move {
            let file = served.lock().unwrap().get(uri.path()).cloned();
            match file {
                Some(file) if file == FORBIDDEN => Err(StatusCode::FORBIDDEN),
                Some(file) => Ok(file),
                None => Err(StatusCode::NOT_FOUND),
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await });
        let state = format!("aci-release-list-{}-{}", std::process::id(), address.port());
        let list = ReleaseList {
            url: format!("http://{address}"),
            root: root(1, HOLDERS, &day(300), &[1, 2]),
            state: std::env::temp_dir().join(state),
        };
        Self { files, list }
    }

    pub fn put(&self, path: &str, file: &[u8]) {
        let mut files = self.files.lock().unwrap();
        files.insert(format!("/{path}"), file.to_vec());
    }

    pub fn forbid(&self, path: &str) {
        self.put(path, FORBIDDEN);
    }

    pub fn publish(&self, edition: Edition) {
        let Edition {
            version, entries, ..
        } = edition;
        let ci = version + edition.ahead;
        let until = |role, days| day(if edition.expired == role { -1 } else { days });
        let mut targets = BTreeMap::new();
        for (name, entry) in entries {
            let hash = sha256(entry);
            self.put(&format!("targets/{hash}.{name}"), entry);
            targets.insert(
                name,
                json!({ "length": entry.len(), "hashes": { "sha256": hash } }),
            );
        }
        let signed = json!({
            "_type": "targets", "spec_version": "1.0.31", "version": version,
            "expires": until("targets", 90), "targets": targets,
        });
        let targets = sign(signed, edition.by);
        self.put(&format!("metadata/{version}.targets.json"), &targets);
        let signed = json!({
            "_type": "snapshot", "spec_version": "1.0.31", "version": ci,
            "expires": until("snapshot", 30), "meta": { "targets.json": { "version": version } },
        });
        let snapshot = sign(signed, &[CI]);
        self.put(&format!("metadata/{ci}.snapshot.json"), &snapshot);
        let signed = json!({
            "_type": "timestamp", "spec_version": "1.0.31", "version": ci,
            "expires": until("timestamp", 2), "meta": { "snapshot.json": { "version": ci } },
        });
        self.put("metadata/timestamp.json", &sign(signed, &[CI]));
    }
}

/// So many days from now, as TUF writes it.
pub fn day(days: i64) -> String {
    let second = jiff::Timestamp::now().as_second() + days * 24 * 60 * 60;
    jiff::Timestamp::from_second(second).unwrap().to_string()
}
