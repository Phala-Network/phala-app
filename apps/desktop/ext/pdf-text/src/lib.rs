//! The text of a PDF attached to a chat. The file comes from anyone, so its
//! size, pages, text and time are limited, and a PDF over a limit is refused:
//! a silently shortened document would make the model answer about half of it.

use std::time::{Duration, Instant};

use pdf_oxide::{document::PdfDocument, error::Error};

pub const MAX_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_PAGES: usize = 300;
/// What the chat accepts of any text file.
pub const MAX_TEXT: usize = 1024 * 1024;
/// Checked after each page.
const MAX_TIME: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PdfError {
    #[error("The PDF is larger than 20 MB.")]
    TooLarge,
    #[error("The PDF has more than 300 pages.")]
    TooManyPages,
    #[error("The PDF has more text than a message takes.")]
    TooMuchText,
    #[error("The PDF takes too long to read.")]
    TooSlow,
    #[error("The PDF needs a password.")]
    Password,
    /// Such as a scan.
    #[error("The PDF has no text, only images.")]
    NoText,
    #[error("The PDF could not be read.")]
    Unreadable,
}

/// The text of all pages, with an empty line between two pages.
pub fn read(pdf: Vec<u8>) -> Result<String, PdfError> {
    if pdf.len() > MAX_BYTES {
        return Err(PdfError::TooLarge);
    }
    let started = Instant::now();
    let document = PdfDocument::from_bytes(pdf).map_err(reason)?;
    if !document.is_authenticated() {
        return Err(PdfError::Password);
    }
    let pages = document.page_count().map_err(reason)?;
    if pages > MAX_PAGES {
        return Err(PdfError::TooManyPages);
    }
    let mut text = String::new();
    for page in 0..pages {
        let content = document.extract_text(page).map_err(reason)?;
        let content = content.trim();
        if !content.is_empty() {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(content);
        }
        if text.len() > MAX_TEXT {
            return Err(PdfError::TooMuchText);
        }
        if started.elapsed() > MAX_TIME {
            return Err(PdfError::TooSlow);
        }
    }
    if text.is_empty() {
        return Err(PdfError::NoText);
    }
    Ok(text)
}

/// The library's message may quote the file, so it goes no further.
fn reason(error: Error) -> PdfError {
    match error {
        Error::EncryptedPdf => PdfError::Password,
        _ => PdfError::Unreadable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A PDF of these page contents, with a Latin font F1 and a Chinese one F2.
    fn pdf(pages: &[&str], trailer: &str) -> Vec<u8> {
        let to_unicode = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap \
             /CMapName /T def 1 begincodespacerange <0000> <FFFF> endcodespacerange \
             2 beginbfchar <0001> <4F60> <0002> <597D> endbfchar endcmap end end";
        let kids: Vec<_> = (0..pages.len())
            .map(|page| format!("{} 0 R", 7 + page * 2))
            .collect();
        let mut objects = vec![
            "<</Type/Catalog/Pages 2 0 R>>".to_owned(),
            format!("<</Type/Pages/Count {}/Kids[{}]>>", pages.len(), kids.join(" ")),
            "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>".to_owned(),
            "<</Type/Font/Subtype/Type0/BaseFont/Song/Encoding/Identity-H/DescendantFonts[5 0 R]/ToUnicode 6 0 R>>".to_owned(),
            "<</Type/Font/Subtype/CIDFontType2/BaseFont/Song/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000>>".to_owned(),
            format!("<</Length {}>>stream\n{to_unicode}\nendstream", to_unicode.len()),
        ];
        for (page, content) in pages.iter().enumerate() {
            objects.push(format!(
                "<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents {} 0 R/Resources<</Font<</F1 3 0 R/F2 4 0 R>>>>>>",
                8 + page * 2
            ));
            objects.push(format!(
                "<</Length {}>>stream\n{content}\nendstream",
                content.len()
            ));
        }
        let mut file = "%PDF-1.7\n".to_owned();
        let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
        for (at, object) in objects.iter().enumerate() {
            table += &format!("{:010} 00000 n \n", file.len());
            file += &format!("{} 0 obj\n{object}\nendobj\n", at + 1);
        }
        let start = file.len();
        file += &format!(
            "{table}trailer\n<</Size {}/Root 1 0 R{trailer}>>\nstartxref\n{start}\n%%EOF",
            objects.len() + 1
        );
        file.into_bytes()
    }

    const ENGLISH: &str = "BT /F1 12 Tf 50 700 Td (Total 42 dollars) Tj ET";
    const CHINESE: &str = "BT /F2 12 Tf 50 700 Td <00010002> Tj ET";

    #[test]
    fn reads_every_page_in_order() {
        let text = read(pdf(&[ENGLISH, "", CHINESE], "")).unwrap();
        assert_eq!(text, "Total 42 dollars\n\n你好");
    }

    #[test]
    fn refuses_what_it_cannot_read_whole() {
        assert_eq!(read(vec![b' '; MAX_BYTES + 1]), Err(PdfError::TooLarge));
        assert_eq!(read(pdf(&vec![""; 301], "")), Err(PdfError::TooManyPages));
        assert_eq!(read(pdf(&["", ""], "")), Err(PdfError::NoText));
        let line = format!("BT /F1 1 Tf 0 700 Td ({}) Tj ET", "word ".repeat(1200));
        assert_eq!(
            read(pdf(&vec![line.as_str(); 250], "")),
            Err(PdfError::TooMuchText)
        );
        let locked = "/ID[<00><00>]/Encrypt<</Filter/Standard/V 1/R 2/P -4/O<0102030405060708091011121314151617181920212223242526272829303132>/U<0102030405060708091011121314151617181920212223242526272829303132>>>";
        assert_eq!(read(pdf(&[ENGLISH], locked)), Err(PdfError::Password));
    }

    #[test]
    fn a_damaged_file_is_an_error_and_not_a_crash() {
        let whole = pdf(&[ENGLISH, CHINESE], "");
        assert_eq!(read(Vec::new()), Err(PdfError::Unreadable));
        for at in (0..whole.len()).step_by(7) {
            let _ = read(whole[..at].to_vec());
            let mut changed = whole.clone();
            changed[at] ^= 0x15;
            let _ = read(changed);
        }
    }
}
