//! Speech by the iPhone or Mac itself. Speech to text, from iOS 26 and macOS 26
//! on: the system may download a language, and sends no sound anywhere. And
//! [`voices`], which read a text aloud. Empty on other systems.
#![cfg(target_vendor = "apple")]

pub mod voices;

use std::ffi::{c_char, c_void, CStr, CString};

use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Ready,
    /// [`prepare`] gets the language.
    Missing,
    /// An older system, a device without the hardware, or a language Apple does not have.
    Unavailable,
}

type Answer = (i32, Option<String>);
type AnswerFn = extern "C" fn(*mut c_void, i32, *const c_char);

extern "C" {
    fn phala_speech_state(language: *const c_char, context: *mut c_void, answer: AnswerFn);
    fn phala_speech_prepare(language: *const c_char, context: *mut c_void, answer: AnswerFn);
    fn phala_speech_transcribe(
        language: *const c_char,
        samples: *const i16,
        count: isize,
        rate: i32,
        context: *mut c_void,
        answer: AnswerFn,
    );
}

/// `language` is a tag such as `zh-CN`, as for the others.
pub async fn state(language: &str) -> State {
    // SAFETY: `ask` gives a context that `answered` takes once.
    let answer = ask(language, |language, context| unsafe {
        phala_speech_state(language, context, answered);
    });
    match answer.await {
        Some((0, _)) => State::Ready,
        Some((1, _)) => State::Missing,
        _ => State::Unavailable,
    }
}

pub async fn prepare(language: &str) -> Result<(), String> {
    // SAFETY: as in `state`.
    let answer = ask(language, |language, context| unsafe {
        phala_speech_prepare(language, context, answered);
    });
    result(answer.await).map(drop)
}

/// The text of a whole recording of one channel, with `rate` samples a second.
pub async fn transcribe(language: &str, samples: &[i16], rate: i32) -> Result<String, String> {
    if samples.is_empty() {
        return Ok(String::new());
    }
    // SAFETY: as in `state`; Swift copies the samples before it returns.
    let answer = ask(language, |language, context| unsafe {
        let count = samples.len().cast_signed();
        phala_speech_transcribe(language, samples.as_ptr(), count, rate, context, answered);
    });
    result(answer.await)
}

fn result(answer: Option<Answer>) -> Result<String, String> {
    match answer {
        Some((0, text)) => Ok(text.unwrap_or_default()),
        Some((_, reason)) => {
            Err(reason.unwrap_or_else(|| "This system has no such speech.".into()))
        }
        None => Err("The speech got no answer.".into()),
    }
}

/// Calls Swift now, so the future holds nothing of the call but its answer.
fn ask(
    text: &str,
    call: impl FnOnce(*const c_char, *mut c_void),
) -> impl std::future::Future<Output = Option<Answer>> + Send + 'static {
    let (sender, answer) = oneshot::channel::<Answer>();
    if let Ok(text) = CString::new(text) {
        call(text.as_ptr(), Box::into_raw(Box::new(sender)).cast());
    }
    async { answer.await.ok() }
}

extern "C" fn answered(context: *mut c_void, number: i32, text: *const c_char) {
    // SAFETY: the context is the box of `ask`, and Swift answers once.
    let sender = unsafe { Box::from_raw(context.cast::<oneshot::Sender<Answer>>()) };
    // SAFETY: Swift gives nothing, or a text that lives until this returns.
    let text = (!text.is_null()).then(|| {
        unsafe { CStr::from_ptr(text) }
            .to_string_lossy()
            .into_owned()
    });
    // Nobody listens any more if the call was cancelled.
    let _ = sender.send((number, text));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// On a Mac with macOS 26: `SPOKEN` is a WAV file, which `say` makes, with "The weather is nice today."
    #[tokio::test]
    #[ignore = "it gets a language from Apple"]
    async fn the_mac_writes_down_what_it_hears() {
        let file = std::fs::read(std::env::var("SPOKEN").unwrap()).unwrap();
        let data = file.windows(4).position(|at| at == b"data").unwrap() + 8;
        let samples: Vec<i16> = file[data..]
            .as_chunks()
            .0
            .iter()
            .map(|pair| i16::from_le_bytes(*pair))
            .collect();
        let before = state("en-US").await;
        println!("before: {before:?}");
        if before == State::Unavailable {
            // As on a virtual Mac, which has none of the hardware for it.
            assert!(prepare("en-US").await.is_err());
            return println!("this Mac writes nothing down");
        }
        prepare("en-US").await.unwrap();
        assert_eq!(state("en-US").await, State::Ready);
        let text = transcribe("en-US", &samples, 16_000).await.unwrap();
        println!("heard: {text}");
        assert!(
            text.to_lowercase().contains("weather is nice today"),
            "{text}"
        );
        assert_eq!(state("tlh").await, State::Unavailable);
    }

    #[tokio::test]
    async fn silence_is_no_text() {
        assert_eq!(transcribe("en-US", &[], 16_000).await, Ok(String::new()));
    }
}
