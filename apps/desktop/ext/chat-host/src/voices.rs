use nsh_core::prelude::*;

/// Voices that read aloud on the device itself, for `chat/read-aloud-native.ts`.
///
/// Android has none on purpose: its engines are ordinary apps that may send the
/// text away, and only their own word says that a voice needs no network.
#[module]
pub struct LocalVoices;

#[module]
impl LocalVoices {
    /// The languages with a voice, such as `en-US`.
    pub async fn languages() -> Vec<String> {
        #[cfg(target_vendor = "apple")]
        return apple_speech::voices::languages().await;
        #[cfg(not(target_vendor = "apple"))]
        Vec::new()
    }

    /// A multiple of the voices' own speed, from the next utterance on.
    pub fn set_speed(speed: f64) {
        #[cfg(target_vendor = "apple")]
        apple_speech::voices::set_speed(speed as f32);
        #[cfg(not(target_vendor = "apple"))]
        let _ = speed;
    }

    /// Reads a JSON list of `Utterance`, until its end or `stop`.
    pub async fn speak(utterances: String) -> Result<(), String> {
        #[cfg(target_vendor = "apple")]
        return apple_speech::voices::speak(&utterances).await;
        #[cfg(not(target_vendor = "apple"))]
        {
            drop(utterances);
            Err("There is no voice.".to_owned())
        }
    }

    /// Ends the reading.
    pub fn stop() {
        #[cfg(target_vendor = "apple")]
        apple_speech::voices::stop();
    }
}
