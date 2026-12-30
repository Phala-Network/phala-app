use chat_records::{open, seal, Place, SealError};
use nsh_core::prelude::*;
use uuid::Uuid;

/// The encryption of a chat's records and images.
#[module]
pub struct ChatRecords;

#[module]
impl ChatRecords {
    pub async fn seal_record(
        key: Vec<u8>,
        vault: String,
        chat: String,
        record: String,
        revision: u32,
        content: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let place = record_place(&vault, &chat, &record, revision)?;
        aside(move || seal(&key, place, &content)).await
    }

    pub async fn open_record(
        key: Vec<u8>,
        vault: String,
        chat: String,
        record: String,
        revision: u32,
        sealed: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let place = record_place(&vault, &chat, &record, revision)?;
        aside(move || open(&key, place, &sealed).map(|content| content.to_vec())).await
    }

    pub async fn seal_blob(
        key: Vec<u8>,
        vault: String,
        chat: String,
        blob: String,
        content: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let place = Place::blob(id(&vault)?, id(&chat)?, id(&blob)?);
        aside(move || seal(&key, place, &content)).await
    }

    pub async fn open_blob(
        key: Vec<u8>,
        vault: String,
        chat: String,
        blob: String,
        sealed: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let place = Place::blob(id(&vault)?, id(&chat)?, id(&blob)?);
        aside(move || open(&key, place, &sealed).map(|content| content.to_vec())).await
    }
}

fn record_place(vault: &str, chat: &str, record: &str, revision: u32) -> Result<Place, String> {
    Ok(Place::record(id(vault)?, id(chat)?, id(record)?, revision))
}

fn id(id: &str) -> Result<Uuid, String> {
    id.parse().map_err(|_| SealError.to_string())
}

/// Not on the UI's thread: an image takes a while.
async fn aside<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, SealError> + Send + 'static,
) -> Result<T, String> {
    let done = chat_channel::on_network(async { tokio::task::spawn_blocking(work).await });
    match done.await {
        Ok(Ok(result)) => result.map_err(|error| error.to_string()),
        _ => Err("The encryption stopped.".to_owned()),
    }
}
