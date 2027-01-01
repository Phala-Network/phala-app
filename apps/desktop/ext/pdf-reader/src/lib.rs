//! The text of a PDF, page by page. Pages are handed out as they are read, so
//! that a file that breaks or stalls the parser still gives what came before.

use serde::Serialize;

#[cfg(feature = "module")]
mod module;
mod picture;

pub use picture::shrink;

#[cfg(feature = "module")]
#[nsh_core::prelude::native_module("pdf-reader")]
fn native(registry: &mut nsh_core::prelude::Registry) {
    registry.module::<module::PdfReader>();
}

/// One line of the program's output.
#[derive(Serialize, Debug, PartialEq)]
#[serde(untagged)]
pub enum Report {
    /// The next page, and how many the document has.
    Page {
        text: String,
        of: usize,
    },
    Trouble {
        trouble: Trouble,
    },
}

/// Why there is no text, in the words of `Trouble` in `documents/document.ts`.
#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Trouble {
    Password,
    Damaged,
    TooSlow,
    PhoneLimit,
}

/// Reads pages until `report` returns `false`, or the document ends.
pub fn read(file: Vec<u8>, mut report: impl FnMut(Report) -> bool) -> Result<(), Trouble> {
    let document = pdf_oxide::PdfDocument::from_bytes(file).map_err(|_| Trouble::Damaged)?;
    if document.is_encrypted() && !document.authenticate(b"").unwrap_or(false) {
        return Err(Trouble::Password);
    }
    let of = document.page_count().map_err(|_| Trouble::Damaged)?;
    for page in 0..of {
        // One broken page is no reason to lose the others.
        let text = document.extract_text(page).unwrap_or_default();
        if !report(Report::Page { text, of }) {
            break;
        }
    }
    Ok(())
}
