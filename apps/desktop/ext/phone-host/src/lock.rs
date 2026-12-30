//! The app's lock: the phone's own check of its user, and a cover that keeps
//! the chat out of the app switcher. When to lock is the shared UI's to say.

use nsh_core::prelude::*;

/// Asks the phone who holds it. Nothing about the user reaches the app but the answer.
#[module]
pub struct PhoneLock;

#[module]
impl PhoneLock {
    /// Whether the phone can check its user: it has a passcode, a face or a
    /// fingerprint. Without one there is nothing to lock with.
    pub async fn available() -> bool {
        phone::available().await
    }

    /// Asks for the face, the fingerprint or the passcode. `reason` is shown to
    /// the user. `false` when they give up or the phone cannot ask now.
    pub async fn unlock(reason: String) -> bool {
        phone::unlock(reason).await
    }

    /// Keeps the app's content out of the app switcher from now on, or no longer.
    pub async fn cover(on: bool) -> Result<(), JsError> {
        let covered = run_on_main_thread(move || phone::cover(on)).await;
        match covered {
            Ok(true) => Ok(()),
            _ => Err(JsError::Error(
                "The app switcher could not be covered.".to_owned(),
            )),
        }
    }
}

#[cfg(target_os = "ios")]
use crate::ios as phone;

#[cfg(target_os = "android")]
mod phone {
    use futures_util::future::BoxFuture;
    use nsh::{
        activity,
        jni::{
            errors::Result,
            objects::{JObject, JValue},
            JNIEnv,
        },
    };

    /// `WindowManager.LayoutParams.FLAG_SECURE`.
    const FLAG_SECURE: i32 = 0x2000;

    /// The `KeyguardManager`.
    fn keyguard<'a>(env: &mut JNIEnv<'a>) -> Result<JObject<'a>> {
        // SAFETY: NSH sets the process's application context, a global
        // reference it never deletes, before a module's code runs.
        #[allow(unsafe_code)]
        let context = unsafe { JObject::from_raw(ndk_context::android_context().context().cast()) };
        let name = env.new_string("keyguard")?;
        env.call_method(
            &context,
            "getSystemService",
            "(Ljava/lang/String;)Ljava/lang/Object;",
            &[JValue::Object(&name)],
        )?
        .l()
    }

    pub async fn available() -> bool {
        nsh::with_env(|env| {
            let keyguard = keyguard(env)?;
            env.call_method(&keyguard, "isDeviceSecure", "()Z", &[])?
                .z()
        })
        .unwrap_or(false)
    }

    /// The system's own screen for this. `BiometricPrompt` answers a class
    /// that only Java can write, and since Android 10 this screen takes a face
    /// or a fingerprint as well as the passcode.
    pub async fn unlock(reason: String) -> bool {
        let asked = nsh::with_env(|env| {
            let keyguard = keyguard(env)?;
            let title = env.new_string(reason)?;
            let intent = env
                .call_method(
                    &keyguard,
                    "createConfirmDeviceCredentialIntent",
                    "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/Intent;",
                    &[JValue::Object(&title), JValue::Object(&JObject::null())],
                )?
                .l()?;
            if intent.is_null() {
                return Ok(None);
            }
            // Boxed: the bare type would borrow `env`.
            let answer: BoxFuture<'static, _> = Box::pin(activity::start_for_result(env, &intent));
            Ok(Some(answer))
        });
        match asked {
            Ok(Some(answer)) => {
                matches!(answer.await, Ok(result) if result.code == activity::RESULT_OK)
            }
            _ => false,
        }
    }

    /// Android 13 can leave the app switcher alone empty. Before it, the flag
    /// also refuses the user's own screenshots.
    pub fn cover(on: bool) -> bool {
        nsh::with_env(|env| {
            let Some(activity) = nsh::presenting_activity(env)? else {
                return Ok(false);
            };
            let version = env
                .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
                .i()?;
            if version >= 33 {
                env.call_method(
                    activity.as_obj(),
                    "setRecentsScreenshotEnabled",
                    "(Z)V",
                    &[JValue::Bool((!on).into())],
                )?;
            } else {
                let window = env
                    .call_method(
                        activity.as_obj(),
                        "getWindow",
                        "()Landroid/view/Window;",
                        &[],
                    )?
                    .l()?;
                let flags = if on { FLAG_SECURE } else { 0 };
                env.call_method(
                    &window,
                    "setFlags",
                    "(II)V",
                    &[JValue::Int(flags), JValue::Int(FLAG_SECURE)],
                )?;
            }
            Ok(true)
        })
        .unwrap_or(false)
    }
}

/// Elsewhere (tests on a computer) there is no lock.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod phone {
    pub async fn available() -> bool {
        false
    }
    pub async fn unlock(_: String) -> bool {
        false
    }
    pub fn cover(_: bool) -> bool {
        false
    }
}
