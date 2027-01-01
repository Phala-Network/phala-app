//! Reads a text aloud with the system's voices, one list of utterances at a time.

use std::ffi::{c_char, c_void};

use crate::{answered, ask, result, AnswerFn};

extern "C" {
    fn phala_voices_languages(context: *mut c_void, answer: AnswerFn);
    fn phala_voices_speak(utterances: *const c_char, context: *mut c_void, answer: AnswerFn);
    fn phala_voices_set_speed(speed: f32);
    fn phala_voices_stop();
}

/// The languages that there is a voice for, such as `en-US`.
pub async fn languages() -> Vec<String> {
    // SAFETY: `ask` gives a context that `answered` takes once.
    let answer = ask("", |_, context| unsafe {
        phala_voices_languages(context, answered);
    });
    let tags = result(answer.await).unwrap_or_default();
    let tags = tags.split(',').filter(|tag| !tag.is_empty());
    tags.map(str::to_owned).collect()
}

/// `utterances` is a JSON list of `{ "text", "language" }`. Ends when all was
/// said, or with [`stop`]. The app's main thread has to run.
pub fn speak(utterances: &str) -> impl std::future::Future<Output = Result<(), String>> + Send {
    // SAFETY: as in `languages`; Swift copies the text before it returns.
    let answer = ask(utterances, |utterances, context| unsafe {
        phala_voices_speak(utterances, context, answered);
    });
    async { result(answer.await).map(drop) }
}

/// A multiple of the voices' own speed, from the next utterance on.
pub fn set_speed(speed: f32) {
    // SAFETY: it takes a number.
    unsafe { phala_voices_set_speed(speed) }
}

/// Ends what an earlier [`speak`] says.
pub fn stop() {
    // SAFETY: it takes nothing.
    unsafe { phala_voices_stop() }
}
