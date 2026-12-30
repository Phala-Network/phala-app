//! The title of a chat: what the model is asked for, and what is taken of its answer.

use std::borrow::Cow;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::value::RawValue;
use zeroize::Zeroizing;

const TITLE_EXCERPT: usize = 2000;
const TITLE_LENGTH: usize = 100;

/// The text of a message, as much of it as a title needs. The rest is read
/// over. It takes a text, or a list of parts that may have a `text`.
struct Excerpt {
    text: Zeroizing<String>,
    chars: usize,
}

impl<'de> DeserializeSeed<'de> for &mut Excerpt {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for &mut Excerpt {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a text or a list of parts")
    }

    fn visit_str<E>(self, text: &str) -> Result<(), E> {
        let newline = if self.chars == 0 { "" } else { "\n" };
        for char in newline.chars().chain(text.chars()) {
            if self.chars == TITLE_EXCERPT {
                break;
            }
            self.text.push(char);
            self.chars += 1;
        }
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut parts: A) -> Result<(), A::Error> {
        while parts.next_element_seed(&mut *self)?.is_some() {}
        Ok(())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut part: A) -> Result<(), A::Error> {
        while let Some(name) = part.next_key::<Cow<'_, str>>()? {
            if name == "text" {
                part.next_value_seed(&mut *self)?;
            } else {
                part.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

pub fn prompt(question: Option<&RawValue>) -> Zeroizing<String> {
    let mut excerpt = Excerpt {
        // Enough from the start, so that growing leaves no copy behind.
        text: Zeroizing::new(String::with_capacity(4 * TITLE_EXCERPT)),
        chars: 0,
    };
    if let Some(question) = question {
        // Of content in another form, the title sees what came before it.
        let _ = excerpt.deserialize(question);
    }
    Zeroizing::new(format!(
        "Write a title of at most six words for a chat that begins with the message below, \
         in the language of the message. Answer with the title only.\n\n{}",
        *excerpt.text
    ))
}

pub fn clean(answer: &str) -> Option<String> {
    let line = answer
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(line.chars().take(TITLE_LENGTH).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn a_title_sees_the_beginning_of_the_question() {
        let excerpt = |content: Value| {
            let content = RawValue::from_string(content.to_string()).unwrap();
            let asked = prompt(Some(&content));
            asked.split_once("\n\n").unwrap().1.to_owned()
        };
        assert_eq!(excerpt(json!("a \"b\"\n c")), "a \"b\"\n c");
        let image = json!({ "type": "image_url", "image_url": { "url": "data:" } });
        let parts = json!([{ "type": "text", "text": "one" }, image, { "text": "two" }]);
        assert_eq!(excerpt(parts), "one\ntwo");
        assert_eq!(excerpt(Value::Null), "");
        let long = vec![json!({ "text": "é".repeat(1500) }); 100];
        assert_eq!(excerpt(long.into()).chars().count(), TITLE_EXCERPT);
    }
}
