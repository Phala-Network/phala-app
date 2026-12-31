//! Pictures for a message, made small enough on the device. The models get no
//! more of them than that, and a photo as it is takes long to send.

use image::{
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    imageops::FilterType,
    metadata::Orientation,
    DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
    ImageResult, Limits,
};
use std::io::Cursor;

const QUALITY: u8 = 85;

/// The picture upright and with at most `side` pixels on its longer side, or as
/// it is when it already fits. Of its other data only the colour profile stays,
/// and of an animation the first picture. What is transparent stays so, as a
/// PNG. Decoding may take `memory` bytes.
pub fn shrink(file: &[u8], side: u32, memory: u64) -> ImageResult<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(file)).with_guessed_format()?;
    let mut limits = Limits::no_limits();
    limits.max_alloc = Some(memory);
    reader.limits(limits.clone());
    let is_png = reader.format() == Some(ImageFormat::Png);
    let mut decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    if width.max(height) <= side {
        return Ok(file.to_vec());
    }
    let profile = decoder.icc_profile().unwrap_or_default();
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    // The decoder does not count the picture that it fills.
    limits.reserve(decoder.total_bytes())?;
    let mut picture = DynamicImage::from_decoder(decoder)?;
    // By a whole factor at first, which is exact and quick. The good filter is slow, and
    // holds a strip of the picture as floats.
    let factor = width.max(height) / side;
    if factor > 1 {
        picture = picture.thumbnail_exact((width / factor).max(1), (height / factor).max(1));
    }
    picture = picture.resize(side, side, FilterType::CatmullRom);
    picture.apply_orientation(orientation);

    let clear = picture.color().has_alpha() && picture.pixels().any(|(.., pixel)| pixel.0[3] < 255);
    let picture = if clear {
        DynamicImage::from(picture.into_rgba8())
    } else {
        picture.into_rgb8().into()
    };
    // One for other colours than these would change them.
    let profile = profile.filter(|profile| profile.get(16..20) == Some(b"RGB "));
    let mut small = Vec::new();
    if is_png || clear {
        write(PngEncoder::new(&mut small), &picture, profile)?;
    } else {
        let encoder = JpegEncoder::new_with_quality(&mut small, QUALITY);
        write(encoder, &picture, profile)?;
    }
    Ok(small)
}

fn write(
    mut encoder: impl ImageEncoder,
    picture: &DynamicImage,
    profile: Option<Vec<u8>>,
) -> ImageResult<()> {
    if let Some(profile) = profile {
        // Without it the colours are a little off, which is no reason to give up.
        let _ = encoder.set_icc_profile(profile);
    }
    picture.write_with_encoder(encoder)
}
