//! Speech to text: a recording goes to the model as the device made it, and its
//! text comes back. Nothing of either is stored.

use std::time::Duration;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::timeout;

use crate::error::{ErrorKind, Result};
use crate::gateway::Gateway;

pub const RECORDING_LIMIT: usize = 10 * 1024 * 1024;
/// The client stops in time: the service does not decode sound.
pub const RECORDING_SECONDS: u64 = 10 * 60;
const ANSWER_TIME: Duration = Duration::from_secs(2 * 60);
/// What a device may record, and the ending by which the gateway knows it.
const MEDIA_TYPES: [(&str, &str); 6] = [
    ("audio/webm", "webm"),
    ("audio/mp4", "mp4"),
    ("audio/ogg", "ogg"),
    ("audio/mpeg", "mp3"),
    ("audio/wav", "wav"),
    ("audio/flac", "flac"),
];

/// A request as `multipart/form-data`, in pieces so that the recording is not
/// held twice.
pub struct Form {
    pub model: String,
    pub content_type: String,
    pub pieces: [Bytes; 3],
}

impl Form {
    pub fn new(
        model: &str,
        content_type: &str,
        language: Option<&str>,
        recording: Bytes,
    ) -> Result<Self> {
        // Parameters such as `codecs` say nothing that the recording does not.
        let given = content_type.split(';').next().unwrap_or_default().trim();
        let known = MEDIA_TYPES
            .iter()
            .find(|(media_type, _)| given.eq_ignore_ascii_case(media_type));
        let is_code = |language: &str| {
            matches!(language.len(), 2..=3)
                && language.bytes().all(|byte| byte.is_ascii_lowercase())
        };
        let (Some((media_type, ending)), false, true) =
            (known, recording.is_empty(), language.is_none_or(is_code))
        else {
            return Err(ErrorKind::InvalidRequest.into());
        };
        // Random, so that no recording can contain it but by chance.
        let mut boundary = [0; 32];
        getrandom::fill(&mut boundary).map_err(|_| ErrorKind::Service)?;
        let boundary = hex::encode(boundary);
        let field = |name: &str, value: &str| {
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
        };
        let mut head = field("model", model);
        if let Some(language) = language {
            head += &field("language", language);
        }
        head += &format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; \
             filename=\"recording.{ending}\"\r\nContent-Type: {media_type}\r\n\r\n"
        );
        Ok(Self {
            model: model.to_owned(),
            content_type: format!("multipart/form-data; boundary={boundary}"),
            pieces: [
                head.into(),
                recording,
                format!("\r\n--{boundary}--\r\n").into(),
            ],
        })
    }
}

#[derive(Serialize)]
pub struct Transcript {
    text: String,
    /// The length that is billed.
    seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    receipt: Option<Value>,
}

/// `held` is what the request keeps from others. It and the recording are let go
/// before the receipt is fetched.
pub async fn transcribe(
    gateway: &Gateway,
    credential: &str,
    form: Form,
    held: impl Send,
) -> Result<Transcript> {
    #[derive(Deserialize)]
    struct Answer {
        text: String,
        usage: Usage,
    }
    #[derive(Deserialize)]
    struct Usage {
        seconds: u64,
    }
    let answer = timeout(ANSWER_TIME, gateway.transcribe(credential, &form));
    let (answer, exchange) = answer.await.map_err(|_| ErrorKind::Timeout)??;
    drop((form, held));
    let Answer { text, usage } = serde_json::from_slice(&answer).map_err(|_| ErrorKind::Service)?;
    Ok(Transcript {
        text,
        seconds: usage.seconds,
        receipt: gateway.receipt(credential, &exchange).await,
    })
}
