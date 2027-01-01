//! The gateway releases that may see prompts. They come from the signed release
//! list, which is asked for again and again. Without a list that holds now, no
//! gateway is accepted.

use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};

use aci_client::aci::release_list::{ListedReleases, ReleaseList};
use aci_client::aci::verifier::GatewayRelease;
use tokio::time::sleep;

const REFRESH: Duration = Duration::from_secs(60 * 60);
const RETRY: Duration = Duration::from_secs(60);

pub enum ReleaseSource {
    List(ReleaseList),
    /// Named one by one, for a test machine.
    Fixed(Vec<GatewayRelease>),
}

/// The accepted releases as of now, shared by all who check a gateway.
#[derive(Clone, Default)]
pub struct Releases(Arc<RwLock<Option<ListedReleases>>>);

impl Releases {
    /// Looks once at the list before it returns, and goes on looking after that.
    pub async fn start(source: ReleaseSource) -> Self {
        let releases = Self::default();
        match source {
            ReleaseSource::Fixed(gateways) => {
                let never = SystemTime::UNIX_EPOCH + Duration::from_secs(u32::MAX.into());
                releases.set(ListedReleases {
                    gateways,
                    services: Vec::new(),
                    expires: never,
                    signed_until: never,
                    root_forbidden: false,
                });
            }
            ReleaseSource::List(list) => {
                // It bridges a host that is down.
                if let Ok(saved) = list.saved().await {
                    releases.set(saved);
                }
                let mut wait = releases.refresh(&list).await;
                let releases = releases.clone();
                tokio::spawn(async move {
                    loop {
                        sleep(wait).await;
                        wait = releases.refresh(&list).await;
                    }
                });
            }
        }
        releases
    }

    /// The releases that list this host, and until when they hold, in
    /// Unix seconds.
    pub fn of(&self, host: &str) -> Option<(Vec<GatewayRelease>, u64)> {
        let listed = self.0.read().expect("the lock is never poisoned");
        let listed = listed.as_ref()?;
        let expires = listed.expires.duration_since(SystemTime::UNIX_EPOCH).ok()?;
        let releases = listed.gateways.iter().filter(|release| release.lists(host));
        (SystemTime::now() < listed.expires)
            .then(|| (releases.cloned().collect(), expires.as_secs()))
    }

    /// In how many hours the list expires, and in how many it needs the holders.
    /// 0 when that is over, or when there is no list.
    pub fn hours_left(&self) -> (u64, u64) {
        let listed = self.0.read().expect("the lock is never poisoned");
        let hours = |at: SystemTime| {
            let left = at.duration_since(SystemTime::now()).unwrap_or_default();
            left.as_secs() / 3600
        };
        listed.as_ref().map_or((0, 0), |listed| {
            (hours(listed.expires), hours(listed.signed_until))
        })
    }

    fn set(&self, listed: ListedReleases) {
        *self.0.write().expect("the lock is never poisoned") = Some(listed);
    }

    /// Returns when to look again. The last list holds until it expires.
    async fn refresh(&self, list: &ReleaseList) -> Duration {
        match list.fetch().await {
            Ok(listed) => {
                if listed.root_forbidden {
                    tracing::warn!("the host of the release list may hold back a newer root");
                }
                self.set(listed);
                REFRESH
            }
            Err(error) => {
                tracing::error!(%error, "no newer release list");
                RETRY
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_says_nothing_after_it_has_expired() {
        let releases = Releases::default();
        assert!(releases.of("example.com").is_none());
        assert_eq!(releases.hours_left(), (0, 0));
        let now = SystemTime::now();
        let signed_until = now + Duration::from_secs(10 * 3600 + 60);
        for (expires, holds, hours) in [
            (now - Duration::from_secs(1), false, 0),
            (now + Duration::from_secs(2 * 3600 + 60), true, 2),
        ] {
            releases.set(ListedReleases {
                gateways: Vec::new(),
                services: Vec::new(),
                expires,
                signed_until,
                root_forbidden: false,
            });
            assert_eq!(releases.of("example.com").is_some(), holds);
            assert_eq!(releases.hours_left(), (hours, 10));
        }
    }
}
