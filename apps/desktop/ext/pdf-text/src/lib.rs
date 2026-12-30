//! The text of a PDF attached to a chat. The file comes from anyone: whoever
//! calls this limits its size, its pages and the time.

use pdf_oxide::{document::PdfDocument, error::Error};

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PdfError {
    #[error("The PDF needs a password.")]
    Password,
    #[error("The PDF could not be read.")]
    Damaged,
}

pub struct Pdf {
    document: PdfDocument,
    pages: usize,
}

impl Pdf {
    pub fn open(file: Vec<u8>) -> Result<Self, PdfError> {
        let document = PdfDocument::from_bytes(file).map_err(reason)?;
        if !document.is_authenticated() {
            return Err(PdfError::Password);
        }
        let pages = document.page_count().map_err(reason)?;
        Ok(Self { document, pages })
    }

    pub fn pages(&self) -> usize {
        self.pages
    }

    /// The text of a page, counted from 0. Empty for a scan.
    pub fn text(&self, page: usize) -> Result<String, PdfError> {
        self.document.extract_text(page).map_err(reason)
    }
}

/// The library's message may quote the file, so it goes no further.
fn reason(error: Error) -> PdfError {
    match error {
        Error::EncryptedPdf => PdfError::Password,
        _ => PdfError::Damaged,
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

    fn read(file: Vec<u8>) -> Result<Vec<String>, PdfError> {
        let pdf = Pdf::open(file)?;
        let page = |page| pdf.text(page).map(|text| text.trim().to_owned());
        (0..pdf.pages()).map(page).collect()
    }

    #[test]
    fn reads_every_page_in_order() {
        let pages = read(pdf(&[ENGLISH, "", CHINESE], "")).unwrap();
        assert_eq!(pages, ["Total 42 dollars", "", "你好"]);
    }

    #[test]
    fn a_locked_file_needs_its_password() {
        let locked = "/ID[<00><00>]/Encrypt<</Filter/Standard/V 1/R 2/P -4/O<0102030405060708091011121314151617181920212223242526272829303132>/U<0102030405060708091011121314151617181920212223242526272829303132>>>";
        assert_eq!(read(pdf(&[ENGLISH], locked)), Err(PdfError::Password));
    }

    #[test]
    fn a_damaged_file_is_an_error_and_not_a_crash() {
        let whole = pdf(&[ENGLISH, CHINESE], "");
        assert_eq!(read(Vec::new()), Err(PdfError::Damaged));
        for at in (0..whole.len()).step_by(7) {
            let _ = read(whole[..at].to_vec());
            let mut changed = whole.clone();
            changed[at] ^= 0x15;
            let _ = read(changed);
        }
    }
}
