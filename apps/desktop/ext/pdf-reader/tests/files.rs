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
