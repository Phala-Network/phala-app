use desktop_core::{
    agents::Agent,
    brand::PRODUCT_NAME,
    config::NotificationPreferences,
    contracts::{AppState, VerificationStatus},
    text::Message,
};
use nsh_core::{notifications::Notification, t};
use std::time::{Duration, Instant};

use crate::shown;

#[derive(Default)]
pub struct Observer {
    faults: [bool; 2],
    /// The session and its failed proof count last seen; `None` until a
    /// backend answers, since the count it starts with is history, not news.
    proof: Option<(Option<String>, u64)>,
    last_alert: [Option<Instant>; 3],
}

impl Observer {
    pub fn next(
        &mut self,
        state: &AppState,
        background: bool,
        config: NotificationPreferences,
        now: Instant,
    ) -> Vec<Alert> {
        let faults = [
            !state.reconnecting
                && (state.status == VerificationStatus::Error || state.error.is_some()),
            state.endpoint_error.is_some(),
        ];
        let failed_proof = state.session_usage.failed_proof;
        let proof = match &self.proof {
            Some((session, seen)) if *session == state.session_id => failed_proof > *seen,
            Some(_) => failed_proof > 0,
            None => false,
        };
        let changed = [
            faults[0] && !self.faults[0],
            faults[1] && !self.faults[1],
            proof,
        ];
        self.faults = faults;
        let answered = state.backend_instance.is_some() && state.backend_connected != Some(false);
        if self.proof.is_some() || answered {
            self.proof = Some((state.session_id.clone(), failed_proof));
        }
        let allowed = [config.gateway, config.local_api, config.verification];
        let mut result = Vec::new();
        for index in 0..3 {
            if background
                && config.enabled
                && allowed[index]
                && changed[index]
                && self.last_alert[index]
                    .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(60))
            {
                self.last_alert[index] = Some(now);
                result.push(Alert::new(index, state));
            }
        }
        result
    }
}
/// Why a notification is due. Its text is made when it shows, in the app's language.
#[derive(Debug, PartialEq)]
pub enum Alert {
    Protection { cause: Message },
    ServiceStopped { port: u16 },
    LocalApi { port: u16 },
    Verification { agent: Option<&'static str> },
}

impl Alert {
    fn new(category: usize, state: &AppState) -> Self {
        let port = state.local_api.port;
        match category {
            0 => Self::Protection {
                cause: cause(state),
            },
            // A stopped service is why its Local API is down: lead with it, as
            // the window does.
            1 if state.backend_connected == Some(false) => Self::ServiceStopped { port },
            1 => Self::LocalApi { port },
            _ => Self::Verification {
                agent: state
                    .activity
                    .iter()
                    .find(|activity| activity.verified == Some(false))
                    .and_then(|activity| Agent::from_id(activity.agent.as_deref()?).ok())
                    .map(Agent::name),
            },
        }
    }

    pub fn notification(self) -> Notification {
        let (id, title, body) = match self {
            Self::Protection { cause } => (
                "protection",
                t!("app.notify.protection"),
                first_line(&shown(&cause)),
            ),
            Self::ServiceStopped { port } => (
                "service-stopped",
                t!("app.service.serviceStoppedTitle"),
                t!(
                    "app.notify.serviceStoppedText",
                    port = port,
                    app = PRODUCT_NAME
                ),
            ),
            Self::LocalApi { port } => (
                "local-api",
                t!("app.service.localApiUnavailable"),
                t!("app.notify.localApiText", port = port),
            ),
            Self::Verification { agent } => (
                "verification",
                t!("app.notify.verification"),
                match agent {
                    Some(agent) => t!("app.notify.verificationAgentText", agent = agent),
                    None => t!("app.notify.verificationText"),
                },
            ),
        };
        Notification::new(id, title, body)
    }
}

/// Why protection failed, or how it stands where the service names no cause.
fn cause(state: &AppState) -> Message {
    state.error.message().unwrap_or_else(|| {
        let protection = state.protection();
        Message {
            text: protection.title,
            code: protection.title_code,
        }
    })
}

/// A notification has room for one short line.
fn first_line(text: &str) -> String {
    const MAX_CHARS: usize = 160;
    let line = text.lines().next().unwrap_or_default();
    if line.chars().count() > MAX_CHARS {
        format!("{}…", line.chars().take(MAX_CHARS - 1).collect::<String>())
    } else {
        line.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use desktop_core::text::Text;
    #[test]
    fn categories_deduplicate_and_respect_foreground_and_master_switch() {
        let mut state = AppState {
            backend_instance: Some("first".into()),
            ..AppState::default()
        };
        let mut observer = Observer::default();
        let now = Instant::now();
        let config = NotificationPreferences {
            gateway: false,
            ..Default::default()
        };
        state.status = VerificationStatus::Error;
        assert!(observer.next(&state, true, config, now).is_empty());
        state.endpoint_error = "private detail".into();
        assert_eq!(observer.next(&state, true, config, now).len(), 1);
        assert!(observer
            .next(&state, true, config, now + Duration::from_secs(120))
            .is_empty());
        state.session_usage.failed_proof = 1;
        assert!(observer.next(&state, false, config, now).is_empty());
        assert!(observer.next(&state, true, config, now).is_empty());
        state.session_usage.failed_proof = 2;
        assert!(observer
            .next(
                &state,
                true,
                NotificationPreferences {
                    enabled: false,
                    ..config
                },
                now
            )
            .is_empty());
        state.session_usage.failed_proof = 3;
        assert_eq!(observer.next(&state, true, config, now).len(), 1);
        state.session_usage.failed_proof = 4;
        assert!(observer.next(&state, true, config, now).is_empty());
    }

    #[test]
    fn a_verification_alert_names_the_agent_without_error_text() {
        let failed = serde_json::from_value(serde_json::json!({
            "id": "r1", "sessionId": "s1", "method": "POST", "path": "/v1/chat/completions",
            "status": 200, "streamed": false, "verified": false, "detail": "private detail",
            "at": 0, "agent": "codex", "leftDevice": true,
        }))
        .unwrap();
        let state = AppState {
            activity: vec![failed],
            ..AppState::default()
        };
        assert_eq!(
            Alert::new(2, &state),
            Alert::Verification {
                agent: Some("Codex")
            }
        );
    }

    #[test]
    fn a_protection_alert_says_the_cause_in_one_short_line() {
        let state = AppState {
            error: Message::from(format!("{}\nsecond line", "x".repeat(200))).into(),
            ..AppState::default()
        };
        let text = first_line(&cause(&state));
        assert_eq!(text.chars().count(), 160, "{text}");
        assert!(text.ends_with('…') && !text.contains("second line"));
    }

    #[test]
    fn a_stopped_service_alert_names_the_service_not_the_listener() {
        let mut observer = Observer::default();
        let mut state = AppState::default();
        state.disconnect("connection refused".into());
        let alerts = observer.next(
            &state,
            true,
            NotificationPreferences::default(),
            Instant::now(),
        );
        assert!(
            matches!(alerts[1], Alert::ServiceStopped { .. }),
            "{alerts:?}"
        );
    }

    #[test]
    fn every_text_made_here_is_in_the_app_s_locale_files() {
        let locales = [
            include_str!("../../../src/nsh/locales/en.json"),
            include_str!("../../../src/nsh/locales/zh.json"),
        ]
        .map(|texts| serde_json::from_str::<serde_json::Value>(texts).unwrap());
        let mut found = 0;
        for source in [
            include_str!("alerts.rs"),
            include_str!("lib.rs"),
            include_str!("update.rs"),
        ] {
            let code = source.split("#[cfg(test)]\nmod tests").next().unwrap();
            for call in code.split("\"app.").skip(1) {
                let key = call.split('"').next().unwrap();
                // The service's texts have their English and their test elsewhere.
                if let Some(code) = key.strip_prefix("service.") {
                    let known = Text::ALL.iter().any(|(known, _)| *known == code);
                    assert!(known || code == "{code}", "{code}");
                    continue;
                }
                found += 1;
                for texts in &locales {
                    assert!(texts[key].is_string(), "{key}");
                }
            }
        }
        assert!(found > 10, "{found}");
    }

    #[test]
    fn failed_proofs_before_the_backend_answers_are_history() {
        let mut observer = Observer::default();
        let config = NotificationPreferences::default();
        let now = Instant::now();
        let mut state = AppState {
            backend_instance: Some("first".into()),
            backend_connected: Some(false),
            session_id: Some("session".into()),
            ..AppState::default()
        };
        state.session_usage.failed_proof = 3;
        assert!(observer.next(&state, true, config, now).is_empty());
        // The first state of a backend that answered sets the baseline.
        state.backend_connected = None;
        assert!(observer.next(&state, true, config, now).is_empty());
        state.session_usage.failed_proof = 4;
        assert_eq!(observer.next(&state, true, config, now).len(), 1);
    }
}
