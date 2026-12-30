//! The iPhone calls that have no safe Rust form.

use std::{io, path::Path};

use objc2_foundation::{NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL};

/// Neither iCloud nor a computer backs this folder up.
#[allow(unsafe_code)]
pub(crate) fn keep_out_of_backups(folder: &Path) -> io::Result<()> {
    let path = folder.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    let yes = NSNumber::new_bool(true);
    // SAFETY: this key takes a boolean as an NSNumber.
    unsafe { url.setResourceValue_forKey_error(Some(&yes), NSURLIsExcludedFromBackupKey) }
        .map_err(|error| io::Error::other(format!("error {}", error.code())))
}
