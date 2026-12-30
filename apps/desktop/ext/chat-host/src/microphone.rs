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
        Ok(chat_recorder::wav(&aside(chat_recorder::stop).await?))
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

/// Speech that the device itself writes down: iPhone and Mac from version 26 on.
#[module]
pub struct LocalSpeech;

#[module]
impl LocalSpeech {
    /// `ready`, `missing` until `prepare` got the language, or `unavailable`.
    pub async fn state(language: String) -> String {
        system::state(language).await
    }

    /// Gets the language from the system's maker.
    pub async fn prepare(language: String) -> Result<(), String> {
        system::prepare(language).await
    }

    /// Ends the recording of `Microphone` and returns its text.
    pub async fn stop(language: String) -> Result<String, String> {
        let samples = aside(chat_recorder::stop).await?;
        system::transcribe(language, samples).await
    }
}

#[cfg(target_vendor = "apple")]
mod system {
    use apple_speech::State;

    pub async fn state(language: String) -> String {
        let state = match apple_speech::state(&language).await {
            State::Ready => "ready",
            State::Missing => "missing",
            State::Unavailable => "unavailable",
        };
        state.to_owned()
    }

    pub async fn prepare(language: String) -> Result<(), String> {
        apple_speech::prepare(&language).await.map_err(failed)
    }

    pub async fn transcribe(language: String, samples: Vec<i16>) -> Result<String, String> {
        let rate = chat_recorder::RATE.cast_signed();
        let text = apple_speech::transcribe(&language, &samples, rate).await;
        text.map_err(failed)
    }

    fn failed(reason: String) -> String {
        tracing::warn!("The system's speech: {reason}");
        chat_recorder::FAILED.to_owned()
    }
}

/// Android's and Windows' own recognizers may send the sound away.
#[cfg(not(target_vendor = "apple"))]
mod system {
    pub async fn state(_: String) -> String {
        "unavailable".to_owned()
    }

    pub async fn prepare(_: String) -> Result<(), String> {
        Err(chat_recorder::FAILED.to_owned())
    }

    pub async fn transcribe(_: String, _: Vec<i16>) -> Result<String, String> {
        Err(chat_recorder::FAILED.to_owned())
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
