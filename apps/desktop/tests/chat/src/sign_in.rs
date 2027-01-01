//! Both issuers: a page to sign in at, OAuth with PKCE (RFC 7636), and who a
//! key belongs to and pays with. Anybody signs in as whom they like. A name that
//! begins with `team` has a plan and two workspaces, one with `spent` a used-up plan.

use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    Form, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tower_http::cors::CorsLayer;

/// Both name a key `sk-<user>.<workspace>.<funding>.<random>`.
#[derive(Clone, Default)]
struct Keys {
    /// Those that work, with the browser that each was made for.
    live: Arc<Mutex<HashMap<String, String>>>,
    /// RedPill's that nobody has activated yet.
    pending: Arc<Mutex<HashMap<String, String>>>,
    used_codes: Arc<Mutex<HashSet<String>>>,
}

impl Keys {
    /// The one before for the same browser and way to pay ends.
    fn add(&self, key: &str, installation: &str) {
        let way = |key: &str| key.rsplit_once('.').map(|(way, _)| way.to_owned());
        let mut live = self.live.lock().unwrap();
        live.retain(|other, browser| browser != installation || way(other) != way(key));
        live.insert(key.to_owned(), installation.to_owned());
    }

    fn remove(&self, key: &str) -> bool {
        self.live.lock().unwrap().remove(key).is_some()
    }

    /// The user, the workspace and the funding of a key that works.
    fn read(&self, headers: &HeaderMap) -> Option<[String; 3]> {
        let key = bearer(headers).filter(|key| self.live.lock().unwrap().contains_key(*key))?;
        let mut parts = key.strip_prefix("sk-")?.split('.').map(str::to_owned);
        Some([parts.next()?, parts.next()?, parts.next()?])
    }
}

fn new_key(user: &str, workspace: &str, funding: &str) -> String {
    let mut id = [0; 8];
    getrandom::fill(&mut id).unwrap();
    format!("sk-{user}.{workspace}.{funding}.{}", hex::encode(id))
}

/// How much of the plan is used, for who has one.
fn plan(user: &str) -> Option<u32> {
    match user.split('-').next() {
        Some("team") => Some(62),
        Some("spent") => Some(100),
        _ => None,
    }
}

const RESETS: &str = "2099-01-05T12:00:00Z";

pub async fn serve() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/{issuer}/authorize", get(ask).post(agree))
        .route("/{issuer}/token", post(token))
        .route("/redpill/account", get(redpill_account))
        .route("/redpill/balance", get(redpill_balance))
        .route("/redpill/key", post(redpill_key).delete(redpill_revoke))
        .route("/redpill/key/activate", post(redpill_activate))
        .route("/phala/self", get(phala_self))
        .route("/phala/revoke", post(phala_revoke))
        .layer(CorsLayer::permissive())
        .with_state(Keys::default());
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

/// What a web page asks Phala for.
pub const PHALA_SCOPE: &str = "private-ai:api-key";

/// What the request asked for, and in the end who agreed. The code is just this.
#[derive(Deserialize, Serialize)]
struct Asked {
    client_id: String,
    redirect_uri: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
    response_type: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    user: String,
    // Only Phala's page asks for these.
    #[serde(default)]
    installation_id: String,
    #[serde(default)]
    workspace: String,
    #[serde(default)]
    funding: String,
}

const WORKSPACES: [(&str, &str); 2] = [("workspace", "Workspace"), ("studio", "Studio")];
const FUNDINGS: [(&str, &str); 2] = [("credits", "Balance"), ("subscription", "Plan")];

async fn ask(Path(issuer): Path<String>, Query(asked): Query<Asked>) -> Response {
    if asked.code_challenge_method != "S256" || asked.response_type != "code" {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if issuer == "phala" && asked.scope != PHALA_SCOPE {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let field = |name: &str, value: &str| {
        let value = value.replace('&', "&amp;").replace('"', "&quot;");
        format!(r#"<input type="hidden" name="{name}" value="{value}">"#)
    };
    let hidden = [
        field("client_id", &asked.client_id),
        field("redirect_uri", &asked.redirect_uri),
        field("state", &asked.state),
        field("code_challenge", &asked.code_challenge),
        field("code_challenge_method", &asked.code_challenge_method),
        field("response_type", &asked.response_type),
    ];
    let choice = |label: &str, name: &str, chosen: &str, options: [(&str, &str); 2]| {
        let options = options.map(|(value, shown)| {
            let selected = if value == chosen { " selected" } else { "" };
            format!(r#"<option value="{value}"{selected}>{shown}</option>"#)
        });
        format!(
            r#"<label>{label} <select name="{name}">{}</select></label>"#,
            options.concat()
        )
    };
    let choices = if issuer == "phala" {
        [
            field("installation_id", &asked.installation_id),
            choice("Workspace", "workspace", &asked.workspace, WORKSPACES),
            choice("Pay with", "funding", &asked.funding, FUNDINGS),
        ]
        .concat()
    } else {
        String::new()
    };
    Html(format!(
        r#"<!doctype html><title>Stand-in sign-in</title><form method="post"><label>User <input name="user" value="alex"></label>{choices}{}<button>Agree</button></form>"#,
        hidden.concat()
    ))
    .into_response()
}

async fn agree(Form(asked): Form<Asked>) -> Redirect {
    let code = BASE64.encode(serde_json::to_vec(&asked).unwrap());
    Redirect::to(&format!(
        "{}?code={code}&state={}",
        asked.redirect_uri, asked.state
    ))
}

#[derive(Deserialize)]
struct Exchange {
    grant_type: String,
    code: String,
    code_verifier: String,
    client_id: String,
    redirect_uri: String,
}

/// Phala's token is the inference key itself. RedPill's only gets one.
async fn token(
    State(keys): State<Keys>,
    Path(issuer): Path<String>,
    Form(exchange): Form<Exchange>,
) -> Response {
    let first = keys
        .used_codes
        .lock()
        .unwrap()
        .insert(exchange.code.clone());
    let asked = BASE64.decode(&exchange.code).ok();
    let asked = asked.and_then(|asked| serde_json::from_slice::<Asked>(&asked).ok());
    let valid = asked.filter(|asked| {
        first
            && exchange.grant_type == "authorization_code"
            && asked.client_id == exchange.client_id
            && asked.redirect_uri == exchange.redirect_uri
            && asked.code_challenge == BASE64.encode(Sha256::digest(&exchange.code_verifier))
    });
    match valid {
        Some(asked) => {
            let token = if issuer == "phala" {
                let key = new_key(&asked.user, &asked.workspace, &asked.funding);
                keys.add(&key, &asked.installation_id);
                key
            } else {
                format!("signed-in-{}", asked.user)
            };
            Json(json!({ "access_token": token, "token_type": "Bearer" })).into_response()
        }
        None => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant" })),
        )
            .into_response(),
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ")
}

fn signed_in(headers: &HeaderMap) -> Option<&str> {
    bearer(headers)?.strip_prefix("signed-in-")
}

/// Who asks RedPill, with a key or with the sign-in itself.
fn redpill_user(keys: &Keys, headers: &HeaderMap) -> Option<String> {
    let user = keys.read(headers).map(|[user, ..]| user);
    user.or_else(|| signed_in(headers).map(str::to_owned))
}

async fn redpill_account(State(keys): State<Keys>, headers: HeaderMap) -> Response {
    let Some(user) = redpill_user(&keys, &headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let mut workspaces = vec![json!({ "id": 1, "name": "Default", "is_default": true })];
    if user.starts_with("team") {
        workspaces.push(json!({ "id": 2, "name": "Studio", "is_default": false }));
    }
    Json(json!({
        "user_id": user, "user_name": user, "organization_name": "Personal",
        "workspaces": workspaces,
    }))
    .into_response()
}

/// The plan is told whatever the key pays with.
async fn redpill_balance(State(keys): State<Keys>, headers: HeaderMap) -> Response {
    let Some(user) = redpill_user(&keys, &headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let used = plan(&user);
    Json(json!({
        "balance_usd": 12.4, "used_percent": used,
        "resets_at": used.map(|_| RESETS), "plan_name": used.map(|_| "Pro"),
    }))
    .into_response()
}

async fn redpill_key(
    State(keys): State<Keys>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let Some(user) = signed_in(&headers).filter(|_| request["installation_id"].is_string()) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let (Some(workspace), Some(funding)) = (
        request["workspace_id"].as_u64(),
        request["funding"].as_str(),
    ) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    // The same request gets the same key as long as it works.
    let installation = request["installation_id"].to_string();
    let way = format!("sk-{user}.{workspace}.{funding}.");
    let before = [&keys.live, &keys.pending].into_iter().find_map(|keys| {
        let keys = keys.lock().unwrap();
        let mut same = keys.iter().filter(|(_, browser)| **browser == installation);
        same.find_map(|(key, _)| key.starts_with(&way).then(|| key.clone()))
    });
    let key = before.unwrap_or_else(|| {
        let key = new_key(user, &workspace.to_string(), funding);
        let mut pending = keys.pending.lock().unwrap();
        pending.insert(key.clone(), installation);
        key
    });
    Json(json!({ "api_key": key, "account_id": user, "workspace_id": workspace, "funding": funding }))
        .into_response()
}

async fn redpill_activate(State(keys): State<Keys>, headers: HeaderMap) -> StatusCode {
    let made =
        bearer(&headers).and_then(|key| Some((key, keys.pending.lock().unwrap().remove(key)?)));
    match made {
        Some((key, installation)) => keys.add(key, &installation),
        None if keys.read(&headers).is_some() => {}
        None => return StatusCode::UNAUTHORIZED,
    }
    StatusCode::NO_CONTENT
}

async fn redpill_revoke(State(keys): State<Keys>, headers: HeaderMap) -> StatusCode {
    let Some(key) = bearer(&headers) else {
        return StatusCode::UNAUTHORIZED;
    };
    keys.remove(key);
    keys.pending.lock().unwrap().remove(key);
    // Also for one that it does not know.
    StatusCode::NO_CONTENT
}

async fn phala_self(State(keys): State<Keys>, headers: HeaderMap) -> Response {
    // The native tests sign in without this page, with `sk-<user>` or `sk-<user>~<workspace>`.
    let simple = bearer(&headers)
        .and_then(|key| key.strip_prefix("sk-"))
        .filter(|user| !user.contains('.'))
        .map(|user| user.split_once('~').unwrap_or((user, "workspace")))
        .map(|(user, workspace)| [user, workspace, "credits"].map(str::to_owned));
    let Some([user, workspace, funding]) = keys.read(&headers).or(simple) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let name = WORKSPACES.iter().find(|(slug, _)| *slug == workspace);
    let mut answer = json!({
        "user": { "id": user, "username": user }, "client_id": "chat",
        "workspace": { "name": name.map(|(_, name)| name), "slug": workspace },
        "credits": { "balance": "12.40", "granted_balance": "0" },
        "funding": funding, "overflow_to_credits": false,
    });
    if user.starts_with("nameless") {
        // The provider does not say which user this is for good.
        answer["user"] = json!({ "username": user });
    }
    if let Some(used) = plan(&user).filter(|_| funding == "subscription") {
        answer["used_percent"] = json!(used);
        answer["resets_at"] = json!(RESETS);
        answer["plan_name"] = json!("Pro");
    }
    Json(answer).into_response()
}

#[derive(Deserialize)]
struct Ended {
    token: String,
}

/// RFC 7009: a key that is not known is no error.
async fn phala_revoke(State(keys): State<Keys>, Form(ended): Form<Ended>) -> StatusCode {
    keys.remove(&ended.token);
    StatusCode::OK
}
