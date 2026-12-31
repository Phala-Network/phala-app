//! Phones have no second process for this, so the file has to be small and the
//! parser runs in a thread that is left behind when it takes too long.

use crate::{read, Report, Trouble};
use nsh_core::prelude::*;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

const MAX_FILE: usize = 20 * 1024 * 1024;
const MAX_PAGES: usize = 500;
const TIME: Duration = Duration::from_secs(30);

/// What a picture may take unpacked: about 60 million pixels. What a progressive JPEG
/// takes beside that is counted before it gets here, by `fits` in `image-metadata.ts`.
const PICTURE_MEMORY: u64 = 192 * 1024 * 1024;

/// Reads the text of PDFs, and makes pictures smaller.
#[module]
pub struct PdfReader;

#[module]
impl PdfReader {
    /// The pages of `file` as a JSON array of reports, until their text is longer than `room` bytes.
    pub async fn read(file: Vec<u8>, room: u32) -> Result<String, String> {
        let reports = blocking(move || within_limits(file, room as usize))
            .await
            .map_err(|error| error.to_string())?;
        serde_json::to_string(&reports).map_err(|error| error.to_string())
    }

    /// The picture with at most `side` pixels on its longer side.
    pub async fn shrink(file: Vec<u8>, side: u32) -> Result<Vec<u8>, String> {
        blocking(move || crate::shrink(&file, side, PICTURE_MEMORY))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
}

/// A thread that was left behind may still hold much memory.
static BUSY: AtomicBool = AtomicBool::new(false);

fn within_limits(file: Vec<u8>, mut left: usize) -> Vec<Report> {
    let only = |trouble| vec![Report::Trouble { trouble }];
    if file.len() > MAX_FILE {
        return only(Trouble::PhoneLimit);
    }
    if BUSY.swap(true, Ordering::AcqRel) {
        return only(Trouble::TooSlow);
    }
    let (send, receive) = mpsc::sync_channel(1);
    let reader = std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                read(file, |report| match report {
                    Report::Page { of, .. } if of > MAX_PAGES => {
                        let _ = send.send(Report::Trouble {
                            trouble: Trouble::PhoneLimit,
                        });
                        false
                    }
                    report => send.send(report).is_ok(),
                })
            }));
            BUSY.store(false, Ordering::Release);
            if let Err(trouble) = result.unwrap_or(Err(Trouble::Damaged)) {
                let _ = send.send(Report::Trouble { trouble });
            }
        });
    if reader.is_err() {
        BUSY.store(false, Ordering::Release);
        return only(Trouble::TooSlow);
    }
    let end = Instant::now() + TIME;
    let mut reports = Vec::new();
    loop {
        match receive.recv_timeout(end.saturating_duration_since(Instant::now())) {
            Ok(report) => {
                let size = match &report {
                    Report::Page { text, .. } => text.len(),
                    Report::Trouble { .. } => 0,
                };
                reports.push(report);
                if size > left {
                    return reports;
                }
                left -= size;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return reports,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                reports.push(Report::Trouble {
                    trouble: Trouble::TooSlow,
                });
                return reports;
            }
        }
    }
}
