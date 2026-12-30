//! Copies a secret, such as the recovery code, so that no clipboard history
//! and no other device keeps it.

use nsh_core::prelude::*;

/// Copies what only the user should see.
#[module]
pub struct PhoneClipboard;

#[module]
impl PhoneClipboard {
    /// On an iPhone it stays on this device and is gone after ten minutes.
    /// Android shows no preview of it, and itself clears the clipboard later.
    pub async fn copy_secret(text: String) -> Result<(), JsError> {
        let copied = run_on_main_thread(move || phone::copy_secret(&text)).await;
        match copied {
            Ok(true) => Ok(()),
            _ => Err(JsError::Error("The clipboard is unavailable.".to_owned())),
        }
    }
}

#[cfg(target_os = "ios")]
use crate::ios as phone;

#[cfg(target_os = "android")]
mod phone {
    use nsh::jni::objects::JValue;

    use crate::android::system_service;

    pub fn copy_secret(text: &str) -> bool {
        nsh::with_env(|env| {
            let label = env.new_string("")?;
            let text = env.new_string(text)?;
            let clip = env
                .call_static_method(
                    "android/content/ClipData",
                    "newPlainText",
                    "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;",
                    &[JValue::Object(&label), JValue::Object(&text)],
                )?
                .l()?;
            // `ClipDescription.EXTRA_IS_SENSITIVE`, which systems before Android 13 also read.
            let sensitive = env.new_string("android.content.extra.IS_SENSITIVE")?;
            let extras = env.new_object("android/os/PersistableBundle", "()V", &[])?;
            env.call_method(
                &extras,
                "putBoolean",
                "(Ljava/lang/String;Z)V",
                &[JValue::Object(&sensitive), JValue::Bool(1)],
            )?;
            let description = env
                .call_method(
                    &clip,
                    "getDescription",
                    "()Landroid/content/ClipDescription;",
                    &[],
                )?
                .l()?;
            env.call_method(
                &description,
                "setExtras",
                "(Landroid/os/PersistableBundle;)V",
                &[JValue::Object(&extras)],
            )?;
            let clipboard = system_service(env, "clipboard")?;
            env.call_method(
                &clipboard,
                "setPrimaryClip",
                "(Landroid/content/ClipData;)V",
                &[JValue::Object(&clip)],
            )?;
            Ok(true)
        })
        .unwrap_or(false)
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod phone {
    pub fn copy_secret(_: &str) -> bool {
        false
    }
}
