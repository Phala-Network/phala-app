use desktop_core::contracts::{
    AccountBalance, AccountBalanceTarget, AccountFunding, AccountLoginDetails, AccountSaveResult,
};
use desktop_core::protocol::ChatKey;
use tokio::sync::{MappedMutexGuard, MutexGuard as AsyncMutexGuard};

use super::credentials::{in_vain, END};
use super::*;
use crate::account_texts::{installation_id, CHAT_INSTALLATION, PHALA_NAME};
use account_login::{PendingLogin, Waiting};

fn save_outcome(result: &watch::Receiver<AccountSaveResult>) -> AccountSaveResult {
    // Hold the read guard through the closure check so a final send cannot
    // race with an earlier observation of Running.
    let outcome = result.borrow();
    if matches!(*outcome, AccountSaveResult::Running) && result.has_changed().is_err() {
        return AccountSaveResult::Failed {
            error: Text::AccountSaveInterrupted.into(),
        };
    }
    outcome.clone()
}

/// With its address in the form that the settings keep.
fn as_kept(mut profile: ConfidentialProfileInput) -> Result<ConfidentialProfileInput, Error> {
    profile.remote_url = desktop_core::config::resolve_profile(profile.clone(), None)
        .map_err(Error::refused)?
        .remote_url;
    Ok(profile)
}

// Else the chat hears nothing of a key that comes at the end.
const _: () = assert!(
    account_login::GIVING_UP.as_secs() + 10 < desktop_core::client::CANCEL_TIMEOUT.as_secs()
);

impl DesktopRuntime {
    /// The sign-in in progress.
    async fn pending_login(&self) -> Result<MappedMutexGuard<'_, PendingLogin>, Error> {
        AsyncMutexGuard::try_map(self.account_login.lock().await, Option::as_mut)
            .map_err(|_| Error::refused(Text::AccountSignInEnded))
    }

    /// Gives up the sign-in in progress, and ends the key that was made for it.
    async fn cancel_pending(
        self: &Arc<Self>,
        slot: &mut Option<PendingLogin>,
    ) -> Result<(), Error> {
        let Some(pending) = slot.as_mut() else {
            return Ok(());
        };
        let key = self.load_profile_key(pending.profile_id())?;
        pending.protect_saved_key(key.as_deref()).await;
        pending.cancel().await?;
        if let Some(pending) = slot.take() {
            // The key may still be on its way. Nobody waits for that.
            drop(self.give_up(pending));
        }
        Ok(())
    }

    /// Ends the key of a sign-in that was given up, once it is there. It goes on when whoever
    /// gave it up is gone, and with the next start when this service ends before. The user hears
    /// of a key that only they can delete.
    fn give_up(self: &Arc<Self>, pending: PendingLogin) -> JoinHandle<Result<(), Error>> {
        let id = pending.presentation.id.clone();
        if let Some(waiting) = pending.waiting() {
            let noted = serde_json::to_value(waiting).map_err(|error| error.to_string());
            let noted = noted.and_then(|waiting| {
                self.local_state.update(|state| {
                    state.given_up_sign_ins.insert(id.clone(), waiting);
                    Ok(())
                })
            });
            if let Err(error) = noted {
                tracing::warn!("A given-up sign-in is not kept for the next start: {error}");
            }
        }
        let runtime = self.clone();
        tokio::spawn(async move {
            let phala = pending.phala.clone();
            let ended = match pending.unused_key().await {
                Ok(Some((provider, key))) => runtime.end_unused(provider, key, &phala).await,
                Ok(None) => Ok(()),
                Err(error) => Err(error.into()),
            };
            if let Err(error) = &ended {
                runtime.report_error(error.clone());
            }
            runtime.local_state.update(|state| {
                state.given_up_sign_ins.shift_remove(&id);
                Ok::<_, Error>(())
            })?;
            ended
        })
    }

    /// Where the provider cannot be asked now, it is asked again until it can.
    async fn end_unused(
        &self,
        provider: ServiceProvider,
        key: String,
        phala: &str,
    ) -> Result<(), Error> {
        match self.end_key(provider, &key, phala).await {
            Ok(()) => Ok(()),
            Err(error) if in_vain(&error) => Err(Error::account(Text::AccountAnswerLost)),
            Err(_) => self.queue_retired(RetiredCredential {
                profile_id: String::new(),
                action: END.into(),
                provider,
                key,
                revoke: true,
                extra: Default::default(),
            }),
        }
    }

    /// Goes on with what the service before did not get to.
    pub(super) async fn finish_given_up(self: &Arc<Self>) {
        let state = self.local_state.read();
        for (id, waiting) in state.unwrap_or_default().given_up_sign_ins {
            let waiting = serde_json::from_value::<Waiting>(waiting).ok();
            // One that cannot be asked about any more can have left a key.
            match waiting.and_then(|waiting| waiting.follow(PHALA_NAME, true).ok()) {
                Some(pending) => drop(self.give_up(pending).await),
                None => {
                    self.report_error(Text::AccountAnswerLost);
                    let forgotten = self.local_state.update(|state| {
                        state.given_up_sign_ins.shift_remove(&id);
                        Ok::<_, Error>(())
                    });
                    if let Err(error) = forgotten {
                        tracing::warn!("{error}");
                    }
                }
            }
        }
    }

    pub async fn begin_account_login(
        self: &Arc<Self>,
        profile: ConfidentialProfileInput,
    ) -> Result<desktop_core::account::LoginPresentation, Error> {
        let mut slot = self
            .account_login
            .try_lock()
            .map_err(|_| Error::account(Text::AccountBusy))?;
        if slot
            .as_ref()
            .is_some_and(|pending| pending.is_active() && pending.profile_id() != profile.id)
        {
            return Err(Error::account(Text::AccountSignInOpen));
        }
        self.cancel_pending(&mut slot).await?;
        let profile = as_kept(profile)?;
        let pending = account_login::begin(profile, PHALA_NAME).await?;
        let presentation = pending.presentation.clone();
        *slot = Some(pending);
        Ok(presentation)
    }

    pub async fn poll_account_login(
        self: &Arc<Self>,
        id: String,
    ) -> Result<Option<AccountLoginDetails>, Error> {
        Ok(self.pending_login().await?.poll(&id).await?)
    }

    pub fn begin_account_save(
        self: &Arc<Self>,
        operation_id: String,
        id: String,
        profile: ConfidentialProfileInput,
        workspace_id: Option<i64>,
        funding: Option<AccountFunding>,
        overflow_to_credits: Option<bool>,
    ) -> Result<AccountSaveResult, Error> {
        uuid::Uuid::parse_str(&operation_id).map_err(|_| "Invalid save operation ID")?;
        let mut operation = self
            .account_save
            .lock()
            .map_err(|_| "Account save unavailable")?;
        if let Some((previous_id, result)) = operation.as_ref() {
            let outcome = save_outcome(result);
            if previous_id == &operation_id {
                return Ok(outcome);
            }
            if matches!(outcome, AccountSaveResult::Running) {
                return Ok(AccountSaveResult::Failed {
                    error: Text::AccountSaveBusy.into(),
                });
            }
        }
        let (sender, receiver) = tokio::sync::watch::channel(AccountSaveResult::Running);
        *operation = Some((operation_id, receiver));
        let runtime = self.clone();
        // The operation belongs to the service, not to the lifetime of an IPC
        // request. A reconnect can read its final outcome without issuing again.
        tokio::spawn(async move {
            let result = match runtime
                .save_account_login(id, profile, workspace_id, funding, overflow_to_credits)
                .await
            {
                Ok(state) => AccountSaveResult::Complete {
                    state: Box::new(state.into()),
                },
                Err(error) => AccountSaveResult::Failed {
                    error: Message::from(desktop_core::protocol::Error::from(error)).into(),
                },
            };
            sender.send_replace(result);
        });
        Ok(AccountSaveResult::Running)
    }

    pub fn account_save_result(&self, operation_id: &str) -> Result<AccountSaveResult, Error> {
        let operation = self
            .account_save
            .lock()
            .map_err(|_| "Account save unavailable")?;
        let (_, result) = operation
            .as_ref()
            .filter(|(id, _)| id == operation_id)
            .ok_or(Error::account(Text::AccountSaveUnknown))?;
        Ok(save_outcome(result))
    }

    pub async fn save_account_login(
        self: &Arc<Self>,
        id: String,
        profile: ConfidentialProfileInput,
        workspace_id: Option<i64>,
        funding: Option<AccountFunding>,
        overflow_to_credits: Option<bool>,
    ) -> Result<AppState, Error> {
        let mut slot = self.account_login.lock().await;
        let credential = slot
            .as_mut()
            .ok_or(Error::refused(Text::AccountSignInEnded))?
            .credential(
                &id,
                &as_kept(profile.clone())?,
                || installation_id(&profile.id),
                workspace_id,
                funding,
                overflow_to_credits,
            )
            .await?;
        let saved = self
            .persist_configuration(
                profile,
                Some(credential.key.clone()),
                Some(credential.auth),
                false,
            )
            .await?;
        if let Some(pending) = slot.as_mut() {
            pending.mark_saved();
        }
        *slot = None;
        self.finish_configuration(saved)
    }

    /// The chat keeps the key itself. No profile gets it.
    pub async fn finish_chat_login(
        &self,
        id: String,
        profile: ConfidentialProfileInput,
        workspace_id: Option<i64>,
        funding: Option<AccountFunding>,
    ) -> Result<ChatKey, Error> {
        let mut slot = self.account_login.lock().await;
        let issued = account_login::finish(
            &mut slot,
            &id,
            &as_kept(profile)?,
            || installation_id(CHAT_INSTALLATION),
            workspace_id,
            funding,
        )
        .await?;
        Ok(ChatKey {
            key: issued.key,
            account_id: issued.account_id,
            active: issued.active,
        })
    }

    /// Waits until it is known what became of its key, for the page to tell it.
    pub async fn cancel_chat_login(self: &Arc<Self>, id: &str) -> Result<(), Error> {
        let mut slot = self.account_login.lock().await;
        let pending = slot.take_if(|pending| pending.presentation.id == id);
        drop(slot);
        match pending {
            Some(pending) => self
                .give_up(pending)
                .await
                .map_err(|_| "The sign-in could not be given up.")?,
            None => Ok(()),
        }
    }

    /// Ends a key at its provider, unless a profile uses it.
    pub async fn end_key(
        &self,
        provider: ServiceProvider,
        key: &str,
        phala: &str,
    ) -> Result<(), Error> {
        let snapshot = self.settings.cleanup_snapshot()?;
        let snapshot = snapshot.ok_or("The profiles cannot be read now.")?;
        if snapshot.holds_key(key) {
            return Ok(());
        }
        Ok(account_login::end_key(provider, key, phala).await?)
    }

    pub async fn account_details(&self, profile_id: String) -> Result<AccountLoginDetails, Error> {
        let snapshot = self.settings.snapshot()?;
        let profile = snapshot
            .config
            .profiles
            .get(&profile_id)
            .ok_or(Error::refused(Text::ProfileGone))?;
        if !account_key(profile.provider, &profile.auth) {
            return Err("Connect RedPill to select a workspace".into());
        }
        let key = snapshot
            .profile_key(&profile_id)
            .ok_or(Error::refused(Text::ProfileSignedOut))?;
        Ok(account_login::account_details(key).await?)
    }

    pub async fn account_balance(
        &self,
        target: AccountBalanceTarget,
    ) -> Result<Option<AccountBalance>, Error> {
        match target {
            AccountBalanceTarget::Login { id } => {
                self.balances
                    .get(format!("login:{id}"), async {
                        let (provider, secret) =
                            self.pending_login().await?.balance_credential(&id).await?;
                        Ok(account_login::account_balance(&provider, &secret).await?)
                    })
                    .await
            }
            AccountBalanceTarget::Profile { profile_id } => {
                let snapshot = self.settings.snapshot()?;
                let profile = self
                    .settings
                    .profile_views(&snapshot)
                    .into_iter()
                    .find(|profile| profile.id == profile_id)
                    .ok_or(Error::refused(Text::ProfileGone))?;
                let key = snapshot.profile_key(&profile_id);
                let credential = profile.credential_ref.as_deref().unwrap_or_default();
                if profile.auth.is_api_key() {
                    let (Some(key), Some(service)) =
                        (key, self.manager.protected_service(&profile))
                    else {
                        return Ok(None);
                    };
                    let url = &profile.remote_url;
                    let result = self
                        .balances
                        .get(
                            format!("profile:{profile_id}:{credential}:{url}"),
                            crate::key_usage::key_usage(service.clone(), key),
                        )
                        .await;
                    if !self
                        .manager
                        .protected_service(&profile)
                        .is_some_and(|current| Arc::ptr_eq(&current, &service))
                    {
                        return Ok(None);
                    }
                    return result;
                }
                let key = key.ok_or(Error::refused(Text::ProfileSignedOut))?;
                self.balances
                    .get(format!("profile:{profile_id}:{credential}"), async {
                        Ok(account_login::account_balance(&profile.provider, key).await?)
                    })
                    .await
            }
        }
    }

    pub async fn cancel_account_login(self: &Arc<Self>, id: String) -> Result<(), Error> {
        let mut slot = self.account_login.lock().await;
        if slot
            .as_ref()
            .is_some_and(|pending| pending.presentation.id == id)
        {
            self.cancel_pending(&mut slot).await?;
        }
        Ok(())
    }
}
