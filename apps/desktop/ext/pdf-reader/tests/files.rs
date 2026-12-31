//! `noembed-*.pdf` are from the tests of pdf.js (Mozilla, Apache-2.0). The others are made for this test.
#![cfg(feature = "program")]

use std::{
    io::Write,
    process::{Command, Stdio},
};

fn read(file: &[u8], room: usize) -> String {
    let mut child = Command::new(env!("CARGO_BIN_EXE_phala-pdf-reader"))
        .arg(room.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(file).unwrap();
    String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
}

/// A document with `count` pages that show the same `content`.
fn pages(count: usize, content: &str) -> Vec<u8> {
    let kids: String = (0..count)
        .map(|page| format!("{} 0 R ", page + 5))
        .collect();
    let mut objects = vec![
        "<</Type/Catalog/Pages 2 0 R>>".to_string(),
        format!("<</Type/Pages/Kids[{kids}]/Count {count}>>"),
        "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>".into(),
        format!("<</Length {}>>stream\n{content}\nendstream", content.len()),
    ];
    objects.extend((0..count).map(|_| "<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F 3 0 R>>>>/Contents 4 0 R>>".to_string()));
    let mut file = "%PDF-1.7\n".to_string();
    let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
    for (index, object) in objects.iter().enumerate() {
        table += &format!("{:010} 00000 n \n", file.len());
        file += &format!("{} 0 obj\n{object}\nendobj\n", index + 1);
    }
    let at = file.len();
    (file
        + &table
        + &format!(
            "trailer\n<</Size {}/Root 1 0 R>>\nstartxref\n{at}\n%%EOF",
            objects.len() + 1
        ))
        .into_bytes()
}

#[test]
fn chinese_and_japanese_are_read_with_and_without_their_fonts() {
    let chinese = read(include_bytes!("files/chrome-zh.pdf"), 100_000);
    assert!(
        chinese.contains("季度报告") && chinese.contains("繁體中文") && chinese.contains("3,500元"),
        "{chinese}"
    );
    for file in [
        &include_bytes!("files/noembed-sjis.pdf")[..],
        include_bytes!("files/noembed-eucjp.pdf"),
        include_bytes!("files/noembed-jis7.pdf"),
        include_bytes!("files/noembed-identity.pdf"),
    ] {
        let text = read(file, 100_000);
        assert!(text.contains("あいうえお"), "{text}");
    }
}

#[test]
fn it_stops_at_the_limit_and_knows_how_many_pages_there_are() {
    let file = pages(
        40,
        "BT /F 12 Tf 50 700 Td (A line of text on this page) Tj ET",
    );
    assert_eq!(read(&file, 100_000).lines().count(), 40);
    let some = read(&file, 200);
    assert!((3..8).contains(&some.lines().count()), "{some}");
    assert!(
        some.lines().all(|line| line.contains("\"of\":40")),
        "{some}"
    );
}

#[test]
fn broken_and_hostile_files_end_with_a_reason_or_no_text() {
    assert_eq!(read(b"no pdf", 1000).trim(), r#"{"trouble":"damaged"}"#);
    for file in [
        &include_bytes!("files/h-loop.pdf")[..],
        include_bytes!("files/h-count.pdf"),
    ] {
        assert!(read(file, 1000).lines().count() <= 1);
    }
    let nested = format!("BT /F 9 Tf {} ET", "[".repeat(2_000_000));
    assert!(read(&pages(1, &nested), 1000).lines().count() <= 1);
}

/// Banks protect statements against changes. Anyone may open them.
#[test]
fn a_file_with_only_an_owner_password_is_read() {
    let text = read(include_bytes!("files/owner-password.pdf"), 100_000);
    assert!(text.contains("Statement of account 4711"), "{text}");
}

mod pictures {
    use super::*;
    use image::{
        codecs::{gif::GifEncoder, jpeg::JpegEncoder},
        metadata::Orientation,
        DynamicImage, Frame, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Rgb, RgbImage,
        Rgba, RgbaImage,
    };
    use std::io::Cursor;

    fn shrink(file: &[u8]) -> Option<Vec<u8>> {
        let mut child = Command::new(env!("CARGO_BIN_EXE_phala-pdf-reader"))
            .args(["picture", "2048"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let _ = child.stdin.take().unwrap().write_all(file);
        let made = child.wait_with_output().unwrap();
        made.status.success().then_some(made.stdout)
    }

    fn encoded(picture: impl Into<DynamicImage>, format: ImageFormat) -> Vec<u8> {
        let mut file = Cursor::new(Vec::new());
        picture.into().write_to(&mut file, format).unwrap();
        file.into_inner()
    }

    fn opened(file: &[u8]) -> (ImageFormat, DynamicImage) {
        let reader = ImageReader::new(Cursor::new(file));
        let reader = reader.with_guessed_format().unwrap();
        (reader.format().unwrap(), reader.decode().unwrap())
    }

    /// Red on the left, blue on the right.
    fn halves(width: u32, height: u32) -> RgbImage {
        let colour = |x| {
            if x < width / 2 {
                [255, 0, 0]
            } else {
                [0, 0, 255]
            }
        };
        RgbImage::from_fn(width, height, |x, _| Rgb(colour(x)))
    }

    #[test]
    fn a_turned_photo_is_upright_and_keeps_its_colours_alone() {
        let mut profile = vec![0; 128];
        profile[16..20].copy_from_slice(b"RGB ");
        // Turned by 90 degrees, and where it was taken.
        let exif = b"MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0Here".to_vec();
        let mut photo = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut photo, 90);
        encoder.set_icc_profile(profile.clone()).unwrap();
        encoder.set_exif_metadata(exif).unwrap();
        halves(5000, 300).write_with_encoder(encoder).unwrap();
        assert!(photo.windows(4).any(|part| part == b"Here"));

        let small = shrink(&photo).unwrap();
        let (format, picture) = opened(&small);
        let picture = picture.into_rgb8();
        assert_eq!(format, ImageFormat::Jpeg);
        assert_eq!(picture.dimensions(), (123, 2048));
        let (top, bottom) = (picture.get_pixel(60, 100), picture.get_pixel(60, 1900));
        assert!(top[0] > 240 && top[2] < 20, "{top:?}");
        assert!(bottom[2] > 240 && bottom[0] < 20, "{bottom:?}");
        let reader = ImageReader::new(Cursor::new(&small)).with_guessed_format();
        let mut decoder = reader.unwrap().into_decoder().unwrap();
        assert_eq!(decoder.icc_profile().unwrap(), Some(profile));
        assert_eq!(decoder.orientation().unwrap(), Orientation::NoTransforms);
        assert_eq!(decoder.exif_metadata().unwrap(), None);
    }

    #[test]
    fn a_picture_takes_no_more_memory_than_it_may() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let file = encoded(halves(3000, 1000), format);
            assert!(pdf_reader::shrink(&file, 2048, 8_900_000).is_err());
            assert!(pdf_reader::shrink(&file, 2048, 40_000_000).is_ok());
        }
    }

    #[test]
    fn what_is_transparent_stays_so() {
        let clear = RgbaImage::from_fn(3000, 90, |x, _| {
            Rgba([0, 200, 0, if x < 1500 { 0 } else { 255 }])
        });
        for format in [ImageFormat::Png, ImageFormat::WebP] {
            let (made, picture) = opened(&shrink(&encoded(clear.clone(), format)).unwrap());
            let picture = picture.into_rgba8();
            assert_eq!((made, picture.dimensions()), (ImageFormat::Png, (2048, 61)));
            assert_eq!(picture.get_pixel(100, 30)[3], 0);
            assert_eq!(picture.get_pixel(1900, 30).0, [0, 200, 0, 255]);
        }
        for (format, made) in [
            (ImageFormat::Png, ImageFormat::Png),
            (ImageFormat::WebP, ImageFormat::Jpeg),
        ] {
            let small = shrink(&encoded(halves(2049, 10), format)).unwrap();
            assert_eq!(opened(&small).0, made);
        }
    }

    #[test]
    fn of_an_animation_the_first_picture_is_left() {
        let frame = |colour| Frame::new(RgbaImage::from_pixel(2100, 60, Rgba(colour)));
        let mut file = Vec::new();
        let mut encoder = GifEncoder::new(&mut file);
        let frames = [frame([250, 0, 0, 255]), frame([0, 0, 250, 255])];
        encoder.encode_frames(frames).unwrap();
        drop(encoder);
        let (format, picture) = opened(&shrink(&file).unwrap());
        assert_eq!(format, ImageFormat::Jpeg);
        let pixel = *picture.into_rgb8().get_pixel(1000, 30);
        assert!(pixel[0] > 230 && pixel[2] < 20, "{pixel:?}");
    }

    #[test]
    fn one_that_fits_is_the_same_file_and_one_that_is_broken_or_too_large_gives_none() {
        let fits = encoded(halves(2048, 20), ImageFormat::Jpeg);
        assert_eq!(shrink(&fits).unwrap(), fits);
        assert_eq!(shrink(b"no picture"), None);
        let large = encoded(halves(4000, 100), ImageFormat::Png);
        assert_eq!(shrink(&large[..large.len() / 2]), None);
        // It says to be of 60,000 x 60,000 pixels.
        let mut bomb = large;
        bomb[16..24].copy_from_slice(&[0, 0, 0xea, 0x60, 0, 0, 0xea, 0x60]);
        assert_eq!(shrink(&bomb), None);
    }
}
