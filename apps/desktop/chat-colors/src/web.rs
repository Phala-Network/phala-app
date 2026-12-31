//! The same for a worker of a web page.

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Colors(crate::Colors);

#[wasm_bindgen]
impl Colors {
    #[wasm_bindgen(constructor)]
    pub fn new(rules: &[u8]) -> Result<Colors, JsError> {
        let colors =
            crate::Colors::new(rules).ok_or_else(|| JsError::new("Rules of another version."))?;
        Ok(Self(colors))
    }

    pub fn begin(&mut self, language: &str) {
        self.0.begin(language);
    }

    /// Three numbers for each piece of the next line: from, to, kind.
    pub fn line(&mut self, line: &str) -> Vec<u32> {
        let pieces = self.0.line(line).into_iter();
        pieces
            .flat_map(|(from, to, kind)| [from, to, kind as u32])
            .collect()
    }
}
