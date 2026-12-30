//! The same for web pages.

use uuid::Uuid;
use wasm_bindgen::prelude::*;

use crate::{open, seal, Place, SealError};

fn id(id: &str) -> Result<Uuid, SealError> {
    id.parse().map_err(|_| SealError)
}

#[wasm_bindgen(js_name = sealRecord)]
pub fn seal_record(
    key: &[u8],
    vault: &str,
    chat: &str,
    record: &str,
    revision: u32,
    content: &[u8],
) -> Result<Vec<u8>, JsError> {
    let place = Place::record(id(vault)?, id(chat)?, id(record)?, revision);
    Ok(seal(key, place, content)?)
}

#[wasm_bindgen(js_name = openRecord)]
pub fn open_record(
    key: &[u8],
    vault: &str,
    chat: &str,
    record: &str,
    revision: u32,
    sealed: &[u8],
) -> Result<Vec<u8>, JsError> {
    let place = Place::record(id(vault)?, id(chat)?, id(record)?, revision);
    Ok(open(key, place, sealed)?.to_vec())
}

#[wasm_bindgen(js_name = sealBlob)]
pub fn seal_blob(
    key: &[u8],
    vault: &str,
    chat: &str,
    blob: &str,
    content: &[u8],
) -> Result<Vec<u8>, JsError> {
    let place = Place::blob(id(vault)?, id(chat)?, id(blob)?);
    Ok(seal(key, place, content)?)
}

#[wasm_bindgen(js_name = openBlob)]
pub fn open_blob(
    key: &[u8],
    vault: &str,
    chat: &str,
    blob: &str,
    sealed: &[u8],
) -> Result<Vec<u8>, JsError> {
    let place = Place::blob(id(vault)?, id(chat)?, id(blob)?);
    Ok(open(key, place, sealed)?.to_vec())
}
