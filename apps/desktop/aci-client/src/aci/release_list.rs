//! The signed list of releases, those of the gateway and of the chat service: a
//! TUF repository. A release is accepted
//! while its file is listed, so that taking it off the list withdraws it.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use reqwest::StatusCode;
use sigstore_tuf::transport::FetchFuture;
use sigstore_tuf::{Error, FileStore, Repository, StoreRepository, Updater, UpdaterConfig};
use tokio::time::timeout;

use super::tls::{error_chain_message, webpki_client};
use super::verifier::{GatewayRelease, GatewayReleaseError};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// For the whole list, so that a slow host cannot hold it back for long.
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const GATEWAY: &str = "gateway-";
const SERVICE: &str = "chat-";
/// An entry is about 2 KiB.
const ENTRY_LIMIT: u64 = 64 * 1024;
/// Holds the highest version of the entries that was ever accepted. A file of our
/// own, so that this does not depend on what the updater keeps, and when.
const ACCEPTED: &str = "accepted-version";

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
    /// Those of the chat service, which requests are sealed to.
    pub services: Vec<GatewayRelease>,
    /// After this the list says nothing any more.
    pub expires: SystemTime,
    /// After this it needs new signatures of the holders. CI alone renews the rest.
    pub signed_until: SystemTime,
    /// The host forbade to look for newer root metadata, where it should have said
    /// that there is none. It may hold some back.
    pub root_forbidden: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ReleaseListError {
    #[error("the release list cannot be used: {}", error_chain_message(.0))]
    List(#[from] Error),
    #[error("the release list did not arrive in time")]
    Slow,
    #[error("version {offered} of the release list is older than {accepted}, which was accepted")]
    Older { offered: u64, accepted: u64 },
    #[error("the state of the release list cannot be kept in {0}: {1}")]
    State(PathBuf, io::Error),
    #[error("the release list holds {name}, which is not understood: {error}")]
    Entry { name: String, error: EntryError },
}

impl ReleaseListError {
    /// Whether a request failed, which says nothing against the list. A host that
    /// answers and has no list, or one that is too large, is not unreachable: no
    /// request failed there, so there is no `source`.
    pub fn is_unreachable(&self) -> bool {
        matches!(
            self,
            Self::Slow
                | Self::List(Error::Transport {
                    source: Some(_),
                    ..
                })
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EntryError {
    #[error(transparent)]
    Release(#[from] GatewayReleaseError),
    #[error("it is a release of another kind than its name says")]
    Kind,
}

/// Reads an entry as every client does. Nothing for one that is not for them: a
/// new kind gets a new name, so that older clients go on.
pub fn read_entry(name: &str, file: &[u8]) -> Result<Option<GatewayRelease>, EntryError> {
    if !is_known(name) {
        return Ok(None);
    }
    let release = GatewayRelease::parse(file)?;
    if release.is_sealed_service() != name.starts_with(SERVICE) {
        return Err(EntryError::Kind);
    }
    Ok(Some(release))
}

fn is_known(name: &str) -> bool {
    name.starts_with(GATEWAY) || name.starts_with(SERVICE)
}

impl ReleaseList {
    /// Fetches the list and checks that enough holders signed it, that it has not
    /// expired, and that it is not older than the last one.
    pub async fn fetch(&self) -> Result<ListedReleases, ReleaseListError> {
        let http = webpki_client(CONNECT_TIMEOUT, REQUEST_TIMEOUT).map_err(Error::transport)?;
        let root_forbidden = Arc::new(AtomicBool::new(false));
        let host = Https {
            http,
            url: self.url.trim_end_matches('/').to_owned(),
            root_forbidden: root_forbidden.clone(),
        };
        let mut listed = timeout(FETCH_TIMEOUT, self.read(host))
            .await
            .map_err(|_| ReleaseListError::Slow)??;
        listed.root_forbidden = root_forbidden.load(Ordering::Relaxed);
        Ok(listed)
    }

    /// The last list, as it was kept, with all the same checks.
    pub async fn saved(&self) -> Result<ListedReleases, ReleaseListError> {
        self.read(StoreRepository::new(FileStore::new(&self.state)))
            .await
    }

    async fn read(
        &self,
        host: impl Repository + 'static,
    ) -> Result<ListedReleases, ReleaseListError> {
        let now = jiff::Timestamp::now();
        let accepted = self.accepted().map_err(|error| self.lost(error))?;
        let mut config = UpdaterConfig::default();
        config.target_max_length = ENTRY_LIMIT;
        let mut list = Updater::new(host, &self.root)?
            .with_config(config)
            .with_store(FileStore::new(&self.state));
        list.refresh(now).await?;

        let trusted = list.trusted();
        let (Some(timestamp), Some(snapshot), Some(targets)) = (
            trusted.timestamp(),
            trusted.snapshot(),
            trusted.targets_role("targets"),
        ) else {
            return Err(Error::NotRefreshed.into());
        };
        let offered = targets.version;
        if offered < accepted {
            return Err(ReleaseListError::Older { offered, accepted });
        }

        let time = |at: jiff::Timestamp| {
            SystemTime::try_from(at).map_err(|error| Error::Malformed(error.to_string()))
        };
        let signed_until = time(targets.expires.min(trusted.root().expires))?;
        let expires = time(timestamp.expires.min(snapshot.expires))?.min(signed_until);
        let names: Vec<_> = targets
            .targets
            .keys()
            .filter(|name| is_known(name))
            .cloned()
            .collect();
        let mut releases = Vec::with_capacity(names.len());
        for name in names {
            let file = list.get_target(&name, now).await?;
            let release = read_entry(&name, &file);
            releases.extend(release.map_err(|error| ReleaseListError::Entry { name, error })?);
        }
        let (services, gateways) = releases
            .into_iter()
            .partition(GatewayRelease::is_sealed_service);
        // Before anybody relies on it.
        self.accept(offered).map_err(|error| self.lost(error))?;
        Ok(ListedReleases {
            gateways,
            services,
            expires,
            signed_until,
            root_forbidden: false,
        })
    }

    fn lost(&self, error: io::Error) -> ReleaseListError {
        ReleaseListError::State(self.state.clone(), error)
    }

    fn accepted(&self) -> io::Result<u64> {
        match fs::read_to_string(self.state.join(ACCEPTED)) {
            Ok(version) => version.parse().map_err(io::Error::other),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
            Err(error) => Err(error),
        }
    }

    /// Whole or not at all, even if the power fails.
    fn accept(&self, version: u64) -> io::Result<()> {
        fs::create_dir_all(&self.state)?;
        let new = self.state.join(format!("{ACCEPTED}.new"));
        let mut file = File::create(&new)?;
        file.write_all(version.to_string().as_bytes())?;
        file.sync_all()?;
        fs::rename(new, self.state.join(ACCEPTED))?;
        #[cfg(unix)]
        File::open(&self.state)?.sync_all()?;
        Ok(())
    }
}

/// `sigstore-tuf`'s own client needs the certificates of the operating system,
/// which the image of a service does not have.
struct Https {
    http: reqwest::Client,
    url: String,
    root_forbidden: Arc<AtomicBool>,
}

impl Https {
    async fn get(&self, path: String, limit: u64) -> Result<Option<Vec<u8>>, Error> {
        let failed = |error| Error::transport_with_source(path.clone(), error);
        let request = self.http.get(format!("{}/{path}", self.url));
        let mut response = request.send().await.map_err(failed)?;
        match response.status() {
            StatusCode::NOT_FOUND => return Ok(None),
            // Some object stores say this of a file that is not there.
            StatusCode::FORBIDDEN => {
                if path.ends_with(".root.json") {
                    self.root_forbidden.store(true, Ordering::Relaxed);
                }
                return Ok(None);
            }
            _ => {}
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
