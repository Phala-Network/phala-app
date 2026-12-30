//! What Apple's systems ask of an app before it hears anything.

use std::sync::mpsc;

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_av_foundation::{AVCaptureDevice, AVMediaTypeAudio};

/// Whether the user allows the microphone. Asks once, and waits for the answer.
/// The system ends an app that asks without `NSMicrophoneUsageDescription`.
#[allow(unsafe_code)]
pub(crate) fn allowed() -> bool {
    let (tell, answer) = mpsc::channel();
    let answered = RcBlock::new(move |allowed: Bool| {
        let _ = tell.send(allowed.as_bool());
    });
    // SAFETY: a constant of the framework, and a block for any thread that the call copies.
    unsafe {
        let Some(audio) = AVMediaTypeAudio else {
            return false;
        };
        AVCaptureDevice::requestAccessForMediaType_completionHandler(audio, &answered);
    }
    answer.recv().unwrap_or(false)
}

#[cfg(target_os = "ios")]
pub(crate) use session::Session;

#[cfg(target_os = "ios")]
mod session {
    use objc2_avf_audio::{
        AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryRecord,
        AVAudioSessionSetActiveOptions,
    };
    use objc2_foundation::NSString;

    /// iPhone's sound is for recording while this is there. Then it is as before,
    /// and the music of another app goes on.
    pub(crate) struct Session {
        category: String,
        options: AVAudioSessionCategoryOptions,
    }

    #[allow(unsafe_code)]
    impl Session {
        /// Nothing without a microphone, or while a call has it.
        pub(crate) fn start() -> Option<Self> {
            // SAFETY: Apple allows these calls on any thread.
            unsafe {
                let session = AVAudioSession::sharedInstance();
                let before = Self {
                    category: session.category().to_string(),
                    options: session.categoryOptions(),
                };
                session
                    .setCategory_error(AVAudioSessionCategoryRecord?)
                    .ok()?;
                session.setActive_error(true).ok()?;
                session.isInputAvailable().then_some(before)
            }
        }
    }

    #[allow(unsafe_code)]
    impl Drop for Session {
        fn drop(&mut self) {
            // SAFETY: as above.
            let restored = unsafe {
                let session = AVAudioSession::sharedInstance();
                let ended = session.setActive_withOptions_error(
                    false,
                    AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation,
                );
                let category = NSString::from_str(&self.category);
                let set = session.setCategory_withOptions_error(&category, self.options);
                ended.and(set)
            };
            if let Err(error) = restored {
                tracing::warn!("The sound is not as before the recording: {}", error.code());
            }
        }
    }
}
