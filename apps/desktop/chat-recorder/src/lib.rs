//! Records the microphone for the chat's dictation, on desktop and phones. The
//! sound rests in memory only: the renderer gets it as a WAV file once the
//! recording stops, and nothing else keeps it.

#[cfg(target_vendor = "apple")]
mod apple;

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    Error, ErrorKind, FromSample, Sample, SampleFormat, SizedSample,
};
use rubato::{audioadapter_buffers::direct::InterleavedSlice, Fft, FixedSync, Resampler};

/// What speech models read. One channel of 16 bits at this rate is 1.8 MiB a minute.
const RATE: u32 = 16_000;
/// The renderer stops after 300 seconds. This holds if it does not come to that.
const LONGEST_SECONDS: usize = 310;

/// Why there is no recording, in the words of the renderer (`MicrophoneTrouble`).
pub type Trouble = &'static str;
pub const DENIED: Trouble = "denied";
const UNAVAILABLE: Trouble = "unavailable";
pub const FAILED: Trouble = "failed";

/// One channel at the rate of the microphone.
#[derive(Default)]
struct Sound {
    samples: Vec<f32>,
    /// How many of them `level` has told about.
    told: usize,
    ended: bool,
}

struct Recording {
    /// Records while it is there.
    _stream: cpal::Stream,
    #[cfg(target_os = "ios")]
    _session: apple::Session,
    sound: Arc<Mutex<Sound>>,
    rate: u32,
}

static CURRENT: Mutex<Option<Recording>> = Mutex::new(None);

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Starts a recording in place of any other. On Apple's systems it asks for the
/// microphone first. On Android the app must have asked.
pub fn start() -> Result<(), Trouble> {
    #[cfg(target_vendor = "apple")]
    if !apple::allowed() {
        return Err(DENIED);
    }
    let mut current = lock(&CURRENT);
    *current = None;
    *current = Some(record().map_err(|error| {
        tracing::warn!("Cannot record: {:?}", error.kind());
        trouble(&error)
    })?);
    Ok(())
}

/// How loud it was since the last call, from 0 to 1, or nothing once the recording has ended.
pub fn level() -> Option<f64> {
    let current = lock(&CURRENT);
    let mut sound = lock(&current.as_ref()?.sound);
    let new = &sound.samples[sound.told..];
    let power = new.iter().map(|sample| sample * sample).sum::<f32>() / new.len().max(1) as f32;
    sound.told = sound.samples.len();
    // From -60 dB, a quiet room, to 0 dB.
    (!sound.ended).then(|| f64::from(1.0 + power.max(1e-9).log10() / 6.0).clamp(0.0, 1.0))
}

/// Ends the recording and returns it as a WAV file.
pub fn stop() -> Result<Vec<u8>, Trouble> {
    let recording = lock(&CURRENT).take().ok_or(FAILED)?;
    let (sound, rate) = (recording.sound.clone(), recording.rate);
    drop(recording);
    let samples = std::mem::take(&mut lock(&sound).samples);
    wav(&samples, rate).ok_or(FAILED)
}

pub fn cancel() {
    *lock(&CURRENT) = None;
}

fn record() -> Result<Recording, Error> {
    #[cfg(target_os = "ios")]
    let session = apple::Session::start().ok_or(ErrorKind::DeviceNotAvailable)?;
    let device = cpal::default_host()
        .default_input_device()
        .ok_or(ErrorKind::DeviceNotAvailable)?;
    let config = device.default_input_config()?;
    let sound = Arc::new(Mutex::new(Sound::default()));
    let start = match config.sample_format() {
        SampleFormat::U8 => stream::<u8>,
        SampleFormat::I16 => stream::<i16>,
        SampleFormat::I24 => stream::<cpal::I24>,
        SampleFormat::I32 => stream::<i32>,
        SampleFormat::F32 => stream::<f32>,
        _ => return Err(ErrorKind::UnsupportedConfig.into()),
    };
    let stream = start(&device, config.into(), &sound)?;
    stream.play()?;
    Ok(Recording {
        _stream: stream,
        #[cfg(target_os = "ios")]
        _session: session,
        sound,
        rate: config.sample_rate(),
    })
}

fn stream<T: SizedSample>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    sound: &Arc<Mutex<Sound>>,
) -> Result<cpal::Stream, Error>
where
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let longest = LONGEST_SECONDS * config.sample_rate as usize;
    let (heard, failed) = (sound.clone(), sound.clone());
    device.build_input_stream(
        config,
        move |data: &[T], _| {
            let mut sound = lock(&heard);
            if sound.samples.len() >= longest {
                sound.ended = true;
                return;
            }
            sound
                .samples
                .extend(data.chunks_exact(channels).map(|frame| {
                    frame.iter().map(|&s| f32::from_sample(s)).sum::<f32>() / channels as f32
                }));
        },
        move |error| match error.kind() {
            // It goes on.
            ErrorKind::DeviceChanged | ErrorKind::Xrun | ErrorKind::RealtimeDenied => {}
            kind => {
                tracing::warn!("The recording ended: {kind:?}");
                lock(&failed).ended = true;
            }
        },
        None,
    )
}

fn trouble(error: &Error) -> Trouble {
    match error.kind() {
        ErrorKind::PermissionDenied => DENIED,
        ErrorKind::DeviceNotAvailable | ErrorKind::HostUnavailable => UNAVAILABLE,
        // E_ACCESSDENIED, when the microphone is off in Windows' privacy settings. cpal has no kind for it there.
        _ if cfg!(windows) && error.to_string().contains("-2147024891") => DENIED,
        _ => FAILED,
    }
}

/// A WAV file of one channel with 16 bits, at `RATE`.
fn wav(samples: &[f32], rate: u32) -> Option<Vec<u8>> {
    let input = InterleavedSlice::new(samples, 1, samples.len()).ok()?;
    let samples = Fft::<f32>::new(rate as usize, RATE as usize, 1024, 1, FixedSync::Both)
        .ok()?
        .process_all(&input, samples.len(), None)
        .ok()?
        .take_data();
    let bytes = u32::try_from(samples.len() * 2).ok()?;
    let mut file = Vec::with_capacity(44 + samples.len() * 2);
    file.extend(b"RIFF");
    file.extend((36 + bytes).to_le_bytes());
    file.extend(b"WAVEfmt ");
    file.extend(16u32.to_le_bytes());
    // PCM, one channel.
    file.extend([1u16, 1].map(u16::to_le_bytes).concat());
    file.extend([RATE, RATE * 2].map(u32::to_le_bytes).concat());
    // Bytes and bits of a sample.
    file.extend([2u16, 16].map(u16::to_le_bytes).concat());
    file.extend(b"data");
    file.extend(bytes.to_le_bytes());
    file.extend(
        samples
            .iter()
            .flat_map(|&sample| i16::from_sample(sample.clamp(-1.0, 1.0)).to_le_bytes()),
    );
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How often a tone goes through zero upwards in a second.
    fn pitch(samples: &[i16]) -> usize {
        samples.windows(2).filter(|w| w[0] < 0 && w[1] >= 0).count() * RATE as usize / samples.len()
    }

    fn samples_of(file: &[u8]) -> Vec<i16> {
        file[44..]
            .as_chunks()
            .0
            .iter()
            .map(|pair| i16::from_le_bytes(*pair))
            .collect()
    }

    #[test]
    fn a_recording_is_a_wav_file_with_the_same_sound() {
        for rate in [16_000, 44_100, 48_000] {
            let tone: Vec<f32> = (0..rate)
                .map(|n| (n as f32 * 440.0 * std::f32::consts::TAU / rate as f32).sin() / 2.0)
                .collect();
            let file = wav(&tone, rate).unwrap();
            let samples = samples_of(&file);
            assert_eq!(samples.len(), RATE as usize, "a second at {rate}");
            assert!(pitch(&samples).abs_diff(440) < 3, "the tone at {rate}");
            let peak = samples.iter().max().unwrap();
            assert!(peak.abs_diff(i16::MAX / 2) < 400, "as loud at {rate}");
            assert_eq!(&file[..4], b"RIFF");
            assert_eq!(file[4..8], (file.len() as u32 - 8).to_le_bytes());
            assert_eq!(file[24..28], RATE.to_le_bytes());
            assert_eq!(file[40..44], (file.len() as u32 - 44).to_le_bytes());
        }
    }

    #[test]
    fn nothing_recorded_is_an_empty_file() {
        assert_eq!(wav(&[], 48_000).unwrap().len(), 44);
    }

    /// Opens the microphone, so only on a machine made for it: `RECORDS` says whether there is one.
    #[test]
    #[ignore = "opens the microphone"]
    fn the_system_microphone_records() {
        if std::env::var_os("RECORDS").is_none() {
            assert_eq!(start(), Err(UNAVAILABLE));
            return;
        }
        start().unwrap();
        std::thread::sleep(std::time::Duration::from_secs(1));
        assert!(level().is_some_and(|level| level > 0.5));
        assert!(pitch(&samples_of(&stop().unwrap())).abs_diff(440) < 10);
        assert_eq!(level(), None);
        assert_eq!(stop(), Err(FAILED));
    }
}
