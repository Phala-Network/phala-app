//! What TypeScript sees.

use std::{collections::HashMap, sync::Arc};

use chat_channel::{
    on_network, Channel, ChannelError, Credential, GatewayRelease, Reply, Request, Verifier,
};
use nsh_core::{data_dir, prelude::*};
use tokio::sync::Mutex;
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::{
    secrets::{phone_store, SecretError, Secrets, ACCOUNT_KEY, CREDENTIAL},
    store::{Record, Store, StoreError},
};

pub(crate) static SECRETS: Secrets = Secrets::new(phone_store);

/// The phone's key for its chats.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum KeyState {
    /// There is a key.
    Ready,
    /// There is none, so one may be made or restored.
    Absent,
    /// The phone does not give the key now. Try again later.
    Locked,
    /// The key can never be read again. Only a passkey or recovery code helps.
    Lost,
    /// The phone's key storage does not work, so nothing may be saved.
    #[default]
    Unavailable,
}

impl From<SecretError> for KeyState {
    fn from(error: SecretError) -> Self {
        match error {
            SecretError::Locked => Self::Locked,
            SecretError::Lost => Self::Lost,
            SecretError::Unavailable => Self::Unavailable,
        }
    }
}

/// The key of this phone's chats, in the phone's own key storage.
#[module]
pub struct PhoneKey;

#[module]
impl PhoneKey {
    /// Whether the key can be used.
    pub async fn state() -> KeyState {
        stored(|| match SECRETS.read(ACCOUNT_KEY)? {
            Some(_) => Ok(KeyState::Ready),
            None => Ok(KeyState::Absent),
        })
        .await
        .unwrap_or_else(KeyState::from)
    }

    /// Makes a key if there is none. A locked or lost key is never replaced.
    pub async fn create() -> KeyState {
        stored(|| SECRETS.create(ACCOUNT_KEY).map(|_| KeyState::Ready))
            .await
            .unwrap_or_else(KeyState::from)
    }

    /// Forgets the key and the sign-in on this phone, a lost key included. For
    /// signing out: the chats open again only with a passkey or recovery code.
    pub async fn clear() -> KeyState {
        stored(|| {
            SECRETS.remove(CREDENTIAL)?;
            SECRETS.remove(ACCOUNT_KEY)?;
            Ok(KeyState::Absent)
        })
        .await
        .unwrap_or_else(KeyState::from)
    }
}

/// Key storage may wait for the phone's secure hardware, so not on the UI's thread.
pub(crate) async fn stored<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, SecretError> + Send + 'static,
) -> Result<T, SecretError> {
    on_network(async move { tokio::task::spawn_blocking(work).await })
        .await
        .map_err(|_| SecretError::Unavailable)?
        .map_err(|_| SecretError::Unavailable)?
}

/// One version of an entry of a chat.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PhoneRecord {
    pub chat: String,
    pub id: String,
    pub revision: u32,
    pub data: String,
}

impl From<Record> for PhoneRecord {
    fn from(record: Record) -> Self {
        let Record {
            chat,
            id,
            revision,
            data,
        } = record;
        Self {
            chat,
            id,
            revision,
            data,
        }
    }
}

/// One account's chats on this phone, encrypted. Its errors have a `code`:
/// `locked`, `lost` or `unavailable` for the key, `damaged`, or `failed`.
#[class]
pub struct PhoneChats {
    store: Arc<Store>,
}

#[class]
impl PhoneChats {
    pub fn new(account: String) -> Result<Self, JsError> {
        let folder = data_dir().ok_or_else(|| secret_error(SecretError::Unavailable))?;
        let store = Store::new(&SECRETS, &folder.join("chats"), account).map_err(store_error)?;
        Ok(Self {
            store: Arc::new(store),
        })
    }

    pub async fn heads(this: Instance<Self>) -> Result<Vec<PhoneRecord>, JsError> {
        let heads = with_store(this, |store| store.heads()).await?;
        Ok(heads.into_iter().map(Into::into).collect())
    }

    pub async fn records(this: Instance<Self>, chat: String) -> Result<Vec<PhoneRecord>, JsError> {
        let records = with_store(this, move |store| store.records(&chat)).await?;
        Ok(records.into_iter().map(Into::into).collect())
    }

    pub async fn record(
        this: Instance<Self>,
        chat: String,
        id: String,
    ) -> Result<Option<PhoneRecord>, JsError> {
        let record = with_store(this, move |store| store.record(&chat, &id)).await?;
        Ok(record.map(Into::into))
    }

    /// Writes the next revision. Gives the stored one, and changes nothing, if
    /// that is not the one before.
    pub async fn write(
        this: Instance<Self>,
        record: PhoneRecord,
    ) -> Result<Option<PhoneRecord>, JsError> {
        let PhoneRecord {
            chat,
            id,
            revision,
            data,
        } = record;
        let record = Record {
            chat,
            id,
            revision,
            data,
        };
        let current = with_store(this, move |store| store.write(&record)).await?;
        Ok(current.map(Into::into))
    }

    pub async fn read_image(
        this: Instance<Self>,
        chat: String,
        id: String,
    ) -> Result<Option<String>, JsError> {
        with_store(this, move |store| store.read_image(&chat, &id)).await
    }

    pub async fn write_image(
        this: Instance<Self>,
        chat: String,
        id: String,
        data: String,
    ) -> Result<(), JsError> {
        with_store(this, move |store| store.write_image(&chat, &id, &data)).await
    }

    /// Deletes a chat with its images.
    pub async fn remove(this: Instance<Self>, chat: String) -> Result<(), JsError> {
        with_store(this, move |store| store.remove(&chat)).await
    }

    /// Deletes the account's chats and their key from this phone.
    pub async fn clear(this: Instance<Self>) -> Result<(), JsError> {
        with_store(this, |store| store.clear()).await
    }
}

async fn with_store<T: Send + 'static>(
    this: Instance<PhoneChats>,
    work: impl FnOnce(&Store) -> Result<T, StoreError> + Send + 'static,
) -> Result<T, JsError> {
    let store = this.with(|this| this.store.clone());
    stored(move || Ok(work(&store)))
        .await
        .map_err(secret_error)?
        .map_err(store_error)
}

fn store_error(error: StoreError) -> JsError {
    let code = match error {
        StoreError::Key(error) => return secret_error(error),
        StoreError::Damaged => "damaged",
        // The system's message has the path, which stays here.
        StoreError::Io(_) | StoreError::Id => "failed",
    };
    JsError::Error(error.to_string()).with_code(code)
}

/// The sealed channel to the chat service.
#[class]
pub struct PhoneChannel {
    channel: Arc<Channel>,
}

#[class]
impl PhoneChannel {
    /// A channel to the service at the origin `gateway`, which has to run one of
    /// `releases` (each a `measurements.json`). Nothing is sent yet.
    pub fn new(gateway: String, releases: Vec<String>) -> Result<Self, JsError> {
        let releases = releases
            .iter()
            .map(|release| GatewayRelease::parse(release.as_bytes()))
            .collect::<Result<_, _>>()
            .map_err(|error| JsError::Error(error.to_string()))?;
        let verifier = Verifier::new(releases);
        #[cfg(feature = "mock-service")]
        let verifier = crate::probe::trust_test_hardware(verifier);
        let channel = Channel::new(&gateway, verifier).map_err(js_error)?;
        Ok(Self {
            channel: Arc::new(channel),
        })
    }

    /// Verifies the service's hardware and release; fails when it cannot.
    pub async fn confirm(this: Instance<Self>) -> Result<(), JsError> {
        let channel = this.with(|this| this.channel.clone());
        on_network(async move { channel.confirm().await })
            .await
            .and_then(|confirmed| confirmed)
            .map_err(js_error)
    }

    /// A request to the service. It is sent by `respond`, once the service is
    /// verified, with the phone's sign-in inside the seal.
    pub fn request(
        &self,
        method: String,
        path: String,
        headers: HashMap<String, String>,
        body: Option<Vec<u8>>,
    ) -> PhoneRequest {
        let cancel = CancellationToken::new();
        PhoneRequest {
            channel: self.channel.clone(),
            request: Some(Request {
                method,
                path,
                headers: headers.into_iter().collect(),
                body: body.unwrap_or_default(),
            }),
            reply: Arc::default(),
            _drop: cancel.clone().drop_guard(),
            cancel,
        }
    }
}

/// The status and headers of an answer.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PhoneResponse {
    pub status: u32,
    pub headers: HashMap<String, String>,
}

/// One request and its answer, read piece by piece.
#[class]
pub struct PhoneRequest {
    channel: Arc<Channel>,
    request: Option<Request>,
    reply: Arc<Mutex<Option<Reply>>>,
    cancel: CancellationToken,
    _drop: DropGuard,
}

#[class]
impl PhoneRequest {
    /// Sends the request, once; resolves with the start of the answer.
    pub async fn respond(this: Instance<Self>) -> Result<PhoneResponse, JsError> {
        let (channel, request, slot, cancel) = this.with_mut(|this| {
            (
                this.channel.clone(),
                this.request.take(),
                this.reply.clone(),
                this.cancel.clone(),
            )
        });
        let request =
            request.ok_or_else(|| js_error(ChannelError::UnsupportedRequest("it was sent")))?;
        let credential = stored(|| SECRETS.read(CREDENTIAL))
            .await
            .map_err(|error| match error {
                // The way out is the same as without one: signing in again.
                SecretError::Lost => signed_out(),
                error => secret_error(error),
            })?
            .and_then(|stored| serde_json::from_slice::<Credential>(&stored).ok())
            .ok_or_else(signed_out)?;
        until_cancelled(cancel, async move {
            let reply = channel.send(&request, Some(&credential)).await?;
            let response = PhoneResponse {
                status: reply.status.into(),
                headers: reply.headers.iter().cloned().collect(),
            };
            *slot.lock().await = Some(reply);
            Ok(response)
        })
        .await
    }

    /// The next piece of the answer's body, or nothing after its sealed end.
    pub async fn read(this: Instance<Self>) -> Result<Option<Vec<u8>>, JsError> {
        let (slot, cancel) = this.with(|this| (this.reply.clone(), this.cancel.clone()));
        until_cancelled(cancel, async move {
            match slot.lock().await.as_mut() {
                Some(reply) => reply.read().await,
                None => Err(ChannelError::UnsupportedRequest("it has no answer yet")),
            }
        })
        .await
    }

    /// Stops the request and closes its connection.
    pub fn cancel(&self) {
        self.cancel.cancel();
        // A read in progress holds the lock, and ends by itself.
        if let Ok(mut reply) = self.reply.try_lock() {
            reply.take();
        }
    }
}

async fn until_cancelled<T: Send + 'static>(
    cancel: CancellationToken,
    work: impl std::future::Future<Output = Result<T, ChannelError>> + Send + 'static,
) -> Result<T, JsError> {
    let done = on_network(async move { cancel.run_until_cancelled(work).await }).await;
    match done.map_err(js_error)? {
        Some(result) => result.map_err(js_error),
        None => Err(JsError::Error("The request was stopped.".to_owned()).with_code("cancelled")),
    }
}

fn signed_out() -> JsError {
    JsError::Error("Sign in to use the chat service.".to_owned()).with_code("signed-out")
}

fn secret_error(error: SecretError) -> JsError {
    JsError::Error(error.to_string()).with_code(match error {
        SecretError::Locked => "locked",
        SecretError::Lost => "lost",
        SecretError::Unavailable => "unavailable",
    })
}

/// The codes of the web client's `OhttpError`, and `network`.
fn js_error(error: ChannelError) -> JsError {
    let code = match error {
        ChannelError::Attestation(_) => "attestation",
        ChannelError::OhttpKey => "ohttp-key",
        ChannelError::Date => "date",
        ChannelError::Refused(_) => "refused",
        ChannelError::Incomplete => "incomplete",
        ChannelError::InvalidResponse => "invalid-response",
        ChannelError::UnsupportedRequest(_) => "unsupported-request",
        ChannelError::Network => "network",
    };
    let status = match error {
        ChannelError::Refused(status) => Some(status),
        _ => None,
    };
    let error = JsError::Error(error.to_string()).with_code(code);
    match status {
        Some(status) => error.with("status", u32::from(status)),
        None => error,
    }
}
