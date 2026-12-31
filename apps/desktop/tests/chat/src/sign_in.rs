//! Both issuers: a page to sign in at, OAuth with PKCE (RFC 7636), and who a
//! key belongs to. Anybody signs in as whom they like.

use std::{
    collections::HashSet,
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

/// RedPill's keys that are activated and not revoked.
type Keys = Arc<Mutex<HashSet<String>>>;

pub async fn serve() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new()
        .route("/{issuer}/authorize", get(ask).post(agree))
        .route("/{issuer}/token", post(token))
        .route("/redpill/account", get(redpill_account))
        .route("/redpill/key", post(redpill_key).delete(redpill_revoke))
        .route("/redpill/key/activate", post(redpill_activate))
        .route("/phala/self", get(phala_self))
        .layer(CorsLayer::permissive())
        .with_state(Keys::default());
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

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
    user: String,
}

async fn ask(Query(asked): Query<Asked>) -> Response {
    if asked.code_challenge_method != "S256" || asked.response_type != "code" {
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
    Html(format!(
        r#"<!doctype html><title>Stand-in sign-in</title><form method="post"><label>User <input name="user" value="alex"></label>{}<button>Agree</button></form>"#,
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
async fn token(Path(issuer): Path<String>, Form(exchange): Form<Exchange>) -> Response {
    let asked = BASE64.decode(&exchange.code).ok();
    let asked = asked.and_then(|asked| serde_json::from_slice::<Asked>(&asked).ok());
    let valid = asked.filter(|asked| {
        exchange.grant_type == "authorization_code"
            && asked.client_id == exchange.client_id
            && asked.redirect_uri == exchange.redirect_uri
            && asked.code_challenge == BASE64.encode(Sha256::digest(&exchange.code_verifier))
    });
    match valid {
        Some(Asked { user, .. }) => {
            let kind = if issuer == "phala" { "sk" } else { "signed-in" };
            Json(json!({ "access_token": format!("{kind}-{user}"), "token_type": "Bearer" }))
                .into_response()
        }
        None => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant" })),
        )
            .into_response(),
    }
}

fn bearer<'a>(headers: &'a HeaderMap, kinds: &[&str]) -> Option<&'a str> {
    let token = headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")?;
    kinds.iter().find_map(|kind| token.strip_prefix(kind))
}

async fn redpill_account(State(keys): State<Keys>, headers: HeaderMap) -> Response {
    let key = bearer(&headers, &["sk-"]).filter(|key| keys.lock().unwrap().contains(*key));
    let user = key.and_then(|key| key.split('.').next());
    match user.or(bearer(&headers, &["signed-in-"])) {
        Some(user) => Json(json!({
            "user_id": user, "user_name": user, "organization_name": "Personal",
            "workspaces": [{ "id": 1, "name": "Default", "is_default": true }],
        }))
        .into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

async fn redpill_key(headers: HeaderMap, Json(request): Json<Value>) -> Response {
    match bearer(&headers, &["signed-in-"]) {
        Some(user) if request["workspace_id"] == 1 && request["installation_id"].is_string() => {
            let mut id = [0; 8];
            getrandom::fill(&mut id).unwrap();
            let key = format!("sk-{user}.{}", hex::encode(id));
            Json(json!({ "api_key": key, "account_id": user, "workspace_id": 1 })).into_response()
        }
        _ => StatusCode::UNAUTHORIZED.into_response(),
    }
}

async fn redpill_activate(State(keys): State<Keys>, headers: HeaderMap) -> StatusCode {
    let Some(key) = bearer(&headers, &["sk-"]) else {
        return StatusCode::UNAUTHORIZED;
    };
    keys.lock().unwrap().insert(key.to_owned());
    StatusCode::NO_CONTENT
}

async fn redpill_revoke(State(keys): State<Keys>, headers: HeaderMap) -> StatusCode {
    match bearer(&headers, &["sk-"]) {
        Some(key) if keys.lock().unwrap().remove(key) => StatusCode::NO_CONTENT,
        _ => StatusCode::UNAUTHORIZED,
    }
}

async fn phala_self(headers: HeaderMap) -> Response {
    match bearer(&headers, &["sk-"]) {
        // The provider does not say which user this is for good.
        Some(user) if user.starts_with("nameless") => Json(json!({
            "user": { "username": user },
            "workspace": { "name": "Workspace", "slug": "workspace" },
        }))
        .into_response(),
        Some(user) => Json(json!({
            "user": { "id": user, "username": user }, "client_id": "chat",
            "workspace": { "name": "Workspace", "slug": "workspace" },
        }))
        .into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}
