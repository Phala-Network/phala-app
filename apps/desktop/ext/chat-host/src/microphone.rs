use nsh_core::prelude::*;

/// The microphone, for `chat/speech-native.ts`. A rejection's message is a `MicrophoneTrouble`.
#[module]
pub struct Microphone;

#[module]
impl Microphone {
    /// Starts a recording in place of any other. The system asks the user the first time.
    pub async fn start() -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            use nsh::permissions::{request, Permission};
            let answer = request(&["android.permission.RECORD_AUDIO"]).await;
            if answer.as_deref() != Ok(&[Permission::Granted]) {
                return Err(chat_recorder::DENIED.to_owned());
            }
        }
        aside(chat_recorder::start).await
    }

    /// How loud it was since the last call, from 0 to 1, or null once the recording has ended.
    pub fn level() -> Option<f64> {
        chat_recorder::level()
    }

    /// Ends the recording and returns it as a WAV file.
    pub async fn stop() -> Result<Vec<u8>, String> {
        aside(chat_recorder::stop).await
    }

    /// Forgets the recording.
    pub async fn cancel() -> Result<(), String> {
        aside(|| {
            chat_recorder::cancel();
            Ok(())
        })
        .await
    }
}

/// The system may take its time with the microphone, so the window does not wait for it.
async fn aside<T: Send + 'static>(
    work: fn() -> Result<T, chat_recorder::Trouble>,
) -> Result<T, String> {
    let done = chat_channel::on_network(async move { tokio::task::spawn_blocking(work).await });
    match done.await {
        Ok(Ok(result)) => result.map_err(str::to_owned),
        _ => Err(chat_recorder::FAILED.to_owned()),
    }
}
