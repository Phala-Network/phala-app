//! The signed list of gateway releases: a TUF repository. A release is accepted
//! while its file is listed, so that taking it off the list withdraws it.

use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use sigstore_tuf::transport::FetchFuture;
use sigstore_tuf::{
    Error, FileStore, Metadata, MetadataStore, Repository, Timestamp, Updater, UpdaterConfig,
};

use super::tls::{error_chain_message, webpki_client};
use super::verifier::{GatewayRelease, GatewayReleaseError};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const GATEWAY: &str = "gateway-";
/// An entry is about 2 KiB.
const ENTRY_LIMIT: u64 = 64 * 1024;

/// Where the list is, and what makes it believable.
#[derive(Clone, Debug)]
pub struct ReleaseList {
    /// Holds `metadata/` and `targets/`. It need not be trusted.
    pub url: String,
    /// The root metadata the program was shipped with. Later ones must be signed
    /// by the holders this one names, and so on.
    pub root: Vec<u8>,
    /// A directory of its own that outlives the process. An older list than the
    /// last one seen there is refused.
    pub state: PathBuf,
}

#[derive(Clone, Debug)]
pub struct ListedReleases {
    pub gateways: Vec<GatewayRelease>,
    /// After this the list says nothing any more.
    pub expires: SystemTime,
    /// After this it needs new signatures of the holders. CI alone renews the rest.
    pub signed_until: SystemTime,
}

#[derive(Debug, thiserror::Error)]
pub enum ReleaseListError {
    #[error("the release list cannot be used: {}", error_chain_message(.0))]
    List(#[from] Error),
    #[error("the state of the release list cannot be kept in {0}")]
    State(PathBuf),
    #[error("the release list holds {name}, which is not understood: {error}")]
    Entry {
        name: String,
        error: GatewayReleaseError,
    },
}

impl ReleaseList {
    /// Fetches the list and checks that enough holders signed it, that it has not
    /// expired, and that it is not older than the last one.
    pub async fn fetch(&self) -> Result<ListedReleases, ReleaseListError> {
        let now = jiff::Timestamp::now();
        let http = webpki_client(CONNECT_TIMEOUT, REQUEST_TIMEOUT).map_err(Error::transport)?;
        let repository = Https {
            http,
            url: self.url.trim_end_matches('/').to_owned(),
        };
        let mut config = UpdaterConfig::default();
        config.target_max_length = ENTRY_LIMIT;
        let state = FileStore::new(&self.state);
        // The updater takes a state it cannot read for an empty one.
        state.load("timestamp.json")?;
        let mut list = Updater::new(repository, &self.root)?
            .with_config(config)
            .with_store(state.clone());
        list.refresh(now).await?;

        let trusted = list.trusted();
        let (Some(timestamp), Some(snapshot), Some(targets)) = (
            trusted.timestamp(),
            trusted.snapshot(),
            trusted.targets_role("targets"),
        ) else {
            return Err(Error::NotRefreshed.into());
        };
        // Nor does it fail when it cannot write it.
        let kept = state.load("timestamp.json")?;
        let kept = kept.and_then(|bytes| Metadata::<Timestamp>::from_slice(&bytes).ok());
        if kept.is_none_or(|kept| kept.signed().version != timestamp.version) {
            return Err(ReleaseListError::State(self.state.clone()));
        }

        let time = |at: jiff::Timestamp| {
            SystemTime::try_from(at).map_err(|error| Error::Malformed(error.to_string()))
        };
        let signed_until = time(targets.expires.min(trusted.root().expires))?;
        let expires = time(timestamp.expires.min(snapshot.expires))?.min(signed_until);
        let names: Vec<_> = targets
            .targets
            .keys()
            .filter(|name| name.starts_with(GATEWAY))
            .cloned()
            .collect();
        let mut gateways = Vec::with_capacity(names.len());
        for name in names {
            let entry = list.get_target(&name, now).await?;
            let release = GatewayRelease::parse(&entry);
            gateways.push(release.map_err(|error| ReleaseListError::Entry { name, error })?);
        }
        Ok(ListedReleases {
            gateways,
            expires,
            signed_until,
        })
    }
}

/// `sigstore-tuf`'s own client needs the certificates of the operating system,
/// which the image of a service does not have.
struct Https {
    http: reqwest::Client,
    url: String,
}

impl Https {
    async fn get(&self, path: String, limit: u64) -> Result<Option<Vec<u8>>, Error> {
        let failed = |error| Error::transport_with_source(path.clone(), error);
        let request = self.http.get(format!("{}/{path}", self.url));
        let mut response = request.send().await.map_err(failed)?;
        // Object stores answer 403 for a file that is not there.
        if [403, 404].contains(&response.status().as_u16()) {
            return Ok(None);
        }
        response.error_for_status_ref().map_err(failed)?;
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(failed)? {
            if (body.len() + chunk.len()) as u64 > limit {
                return Err(Error::transport(format!("{path} is too large")));
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Some(body))
    }
}

impl Repository for Https {
    fn fetch_metadata<'a>(&'a self, name: &'a str, max_length: u64) -> FetchFuture<'a> {
        Box::pin(self.get(format!("metadata/{name}"), max_length))
    }

    fn fetch_target<'a>(&'a self, path: &'a str, max_length: u64) -> FetchFuture<'a> {
        Box::pin(self.get(format!("targets/{path}"), max_length))
    }
}
