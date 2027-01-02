use std::sync::OnceLock;

use nsh_core::prelude::*;

use crate::{aside, failure, sealed_values::SealedValues, sign_in};

type OpenValues = fn() -> Result<SealedValues, String>;

static OPEN: OnceLock<OpenValues> = OnceLock::new();
static VALUES: OnceLock<SealedValues> = OnceLock::new();

/// Tells where this app keeps its sealed values. The first call counts.
pub fn keep_values_with(open: OpenValues) {
    let _ = OPEN.set(open);
}

/// Nothing where the app's host keeps none.
pub(crate) fn values() -> Result<Option<&'static SealedValues>, String> {
    if VALUES.get().is_none() {
        let Some(open) = OPEN.get() else {
            return Ok(None);
        };
        let opened = open()?;
        return Ok(Some(VALUES.get_or_init(|| opened)));
    }
    Ok(VALUES.get())
}

/// What the chat keeps on this device, sealed: `SealedValues` in `chat/device-native.ts`.
#[module]
pub struct ChatValues;

#[module]
impl ChatValues {
    /// All of an account, as JSON.
    pub async fn open(account: String) -> Result<String, JsError> {
        let opened = with_values(account, SealedValues::open).await?;
        serde_json::to_string(&opened).map_err(|_| not_kept())
    }

    /// Replaces a value of an open account.
    pub async fn set(account: String, key: String, data: String) -> Result<(), JsError> {
        with_values(account, move |values, account| {
            values.set(account, &key, &data)
        })
        .await
    }

    pub async fn remove(account: String, key: String) -> Result<(), JsError> {
        with_values(account, move |values, account| values.remove(account, &key)).await
    }

    /// Deletes all of an account, its key too.
    pub async fn clear(account: String) -> Result<(), JsError> {
        with_values(account, SealedValues::clear).await
    }
}

/// The key store may ask the user, so nothing else waits for it.
async fn with_values<T: Send + 'static>(
    account: String,
    work: impl FnOnce(&SealedValues, &str) -> std::io::Result<T> + Send + 'static,
) -> Result<T, JsError> {
    // Folder permissions and keys never open through the general values API.
    if account.starts_with("chat folders.")
        || [sign_in::PLACE, sign_in::WAITING].contains(&account.as_str())
    {
        return Err(not_kept());
    }
    let done = aside(move || {
        let values = values()?.ok_or("This app keeps no values.")?;
        work(values, &account).map_err(|error| error.to_string())
    });
    match done.await {
        Some(Ok(value)) => Ok(value),
        Some(Err(error)) => {
            // The message may have the path, which stays here.
            tracing::warn!("Sealed values: {error}");
            Err(not_kept())
        }
        None => Err(not_kept()),
    }
}

fn not_kept() -> JsError {
    failure(
        "failed",
        "What the chat keeps on this device could not be read or saved.",
    )
}
