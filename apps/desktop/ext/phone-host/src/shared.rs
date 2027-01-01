//! What the iPhone's share extension (`phone/share`) leaves for the app. The
//! extension cannot open the app, so both use a folder of their app group. The
//! extension seals each item to the app's public key there (HPKE, RFC 9180):
//! it can write items, and only the app can read them. The private key is in
//! the keychain of the app alone.
//!
//! An item is the 32 bytes of the encapsulated key, the length of the sealed
//! name as four bytes (big endian), the sealed name and the sealed content. A
//! text has an empty name.

use std::{fs, io, path::Path};

use hpke::{
    aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256, setup_receiver, Deserializable,
    Kem, OpModeR, Serializable,
};

type PrivateKey = <X25519HkdfSha256 as Kem>::PrivateKey;
type EncappedKey = <X25519HkdfSha256 as Kem>::EncappedKey;

const INFO: &[u8] = b"Phala shared item 1";
const EXTENSION: &str = "shared";
/// The app's public key.
const KEY: &str = "key";

pub(crate) struct Item {
    /// Of a file. A text has none.
    pub name: Option<String>,
    pub content: Vec<u8>,
}

/// A new private key, as the keychain keeps it.
pub(crate) fn new_key() -> Vec<u8> {
    X25519HkdfSha256::gen_keypair().0.to_bytes().to_vec()
}

/// Lets the extension seal items to `key`.
pub(crate) fn publish_key(folder: &Path, key: &[u8]) -> io::Result<()> {
    let public = X25519HkdfSha256::sk_to_pk(&private(key)?).to_bytes();
    let path = folder.join(KEY);
    if fs::read(&path).is_ok_and(|published| published == public.as_slice()) {
        return Ok(());
    }
    private_fs::publish(&path, private_fs::Publish::Replace, |file| {
        io::Write::write_all(file, &public)
    })
}

/// Takes one item out of the folder. What does not open is of an earlier key, and is deleted too.
pub(crate) fn next(folder: &Path, key: &[u8]) -> io::Result<Option<Item>> {
    let key = private(key)?;
    let mut paths = fs::read_dir(folder)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<io::Result<Vec<_>>>()?;
    paths.retain(|path| path.extension().is_some_and(|name| name == EXTENSION));
    // The extension names them by time.
    paths.sort();
    for path in paths {
        let sealed = fs::read(&path)?;
        fs::remove_file(&path)?;
        match open(&key, &sealed) {
            Some(item) => return Ok(Some(item)),
            None => tracing::warn!("A shared item could not be opened."),
        }
    }
    Ok(None)
}

fn private(key: &[u8]) -> io::Result<PrivateKey> {
    PrivateKey::from_bytes(key).map_err(|_| io::ErrorKind::InvalidData.into())
}

fn open(key: &PrivateKey, sealed: &[u8]) -> Option<Item> {
    let (encapsulated, rest) = sealed.split_at_checked(EncappedKey::size())?;
    let (length, rest) = rest.split_first_chunk()?;
    let (name, content) = rest.split_at_checked(u32::from_be_bytes(*length) as usize)?;
    let mut receiver = setup_receiver::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base,
        key,
        &EncappedKey::from_bytes(encapsulated).ok()?,
        INFO,
    )
    .ok()?;
    let name = String::from_utf8(receiver.open(name, &[]).ok()?).ok()?;
    let content = receiver.open(content, &[]).ok()?;
    let name = (!name.is_empty()).then_some(name);
    Some(Item { name, content })
}

#[cfg(test)]
mod tests {
    use hpke::{setup_sender, OpModeS};
    use uuid::Uuid;

    use super::*;

    /// What the extension does.
    fn seal(folder: &Path, file: &str, name: &str, content: &[u8]) {
        let public = fs::read(folder.join(KEY)).unwrap();
        let public = <X25519HkdfSha256 as Kem>::PublicKey::from_bytes(&public).unwrap();
        let (encapsulated, mut sender) = setup_sender::<
            ChaCha20Poly1305,
            HkdfSha256,
            X25519HkdfSha256,
        >(&OpModeS::Base, &public, INFO)
        .unwrap();
        let name = sender.seal(name.as_bytes(), &[]).unwrap();
        let sealed = [
            encapsulated.to_bytes().as_slice(),
            &(name.len() as u32).to_be_bytes(),
            &name,
            &sender.seal(content, &[]).unwrap(),
        ]
        .concat();
        fs::write(folder.join(file), sealed).unwrap();
    }

    #[test]
    fn items_come_in_order_once_and_only_with_the_key_they_were_sealed_to() {
        let folder = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&folder).unwrap();
        let earlier = new_key();
        publish_key(&folder, &earlier).unwrap();
        seal(&folder, "1.shared", "", b"of an earlier install");
        let key = new_key();
        publish_key(&folder, &key).unwrap();
        seal(&folder, "3.shared", "计划.txt", "内容".as_bytes());
        seal(&folder, "2.shared", "", b"https://example.com");
        fs::write(folder.join("0.shared"), b"damaged").unwrap();
        fs::write(folder.join("4.part"), b"being written").unwrap();

        let text = next(&folder, &key).unwrap().unwrap();
        assert_eq!(
            (text.name, text.content),
            (None, b"https://example.com".to_vec())
        );
        let file = next(&folder, &key).unwrap().unwrap();
        assert_eq!(file.name.as_deref(), Some("计划.txt"));
        assert_eq!(file.content, "内容".as_bytes());
        assert!(next(&folder, &key).unwrap().is_none());
        let left = fs::read_dir(&folder).unwrap().count();
        assert_eq!(left, 2, "the public key and the unfinished item");
        fs::remove_dir_all(folder).unwrap();
    }
}
