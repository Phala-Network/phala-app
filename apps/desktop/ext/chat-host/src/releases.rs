use std::time::SystemTime;

use chat_channel::{on_network, ReleaseList, ReleaseListError};
use nsh_core::prelude::*;
use serde_json::json;

use crate::{copy::place, failure};

/// The signed list of releases.
#[module]
pub struct ChatReleases;

#[module]
impl ChatReleases {
    /// The list as it holds now, as JSON, or the last one while there is no newer
    /// one to get. `root` is the root metadata that the app was shipped with.
    pub async fn read(url: String, root: String) -> Result<String, JsError> {
        let dir = place().ok_or_else(|| failure("failed", "There is no place for files."))?;
        let list = ReleaseList {
            url,
            root: root.into(),
            state: dir.join("release-list"),
        };
        let read = async move {
            match list.fetch().await {
                Ok(listed) => Ok(listed),
                Err(missed) => list.saved().await.map_err(|_| missed),
            }
        };
        let listed = on_network(read)
            .await
            .map_err(|error| failure("network", error))?
            .map_err(js_error)?;
        let files = |releases: Vec<_>| -> Vec<_> {
            let releases = releases.iter();
            releases
                .map(chat_channel::GatewayRelease::to_measurements)
                .collect()
        };
        let expires = listed.expires.duration_since(SystemTime::UNIX_EPOCH);
        let list = json!({
            "service": files(listed.services),
            "gateway": files(listed.gateways),
            "expires": expires.unwrap_or_default().as_millis() as u64,
        });
        Ok(list.to_string())
    }
}

/// `network` when the list could not be reached. The message has no path of this device.
fn js_error(error: ReleaseListError) -> JsError {
    match error {
        ReleaseListError::State(..) => failure("failed", "its state cannot be kept"),
        error if error.is_unreachable() => failure("network", error),
        error => failure("failed", error),
    }
}
