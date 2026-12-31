//! Coming back from the browser, which on Android stays in front of the app.

use nsh_core::prelude::*;

/// The browser that the app opened in front of itself.
#[module]
pub struct PhoneBrowser;

#[module]
impl PhoneBrowser {
    /// Puts the app in front again, which closes a tab that lies over it. Android
    /// may refuse it where the browser is an app of its own, and the user goes back
    /// by hand then. An iPhone's sign-in window is closed by whoever opened it.
    pub async fn leave() {
        #[cfg(target_os = "android")]
        let _ = run_on_main_thread(android::to_front).await;
    }
}

#[cfg(target_os = "android")]
mod android {
    use nsh::jni::objects::JValue;

    use crate::android::context;

    /// As the user's press on the app's icon does. NSH's activity is the first of
    /// its task and `singleTask`, so the system ends what is above it.
    pub fn to_front() {
        let started = nsh::with_env(|env| {
            let context = context();
            let packages = env
                .call_method(
                    &context,
                    "getPackageManager",
                    "()Landroid/content/pm/PackageManager;",
                    &[],
                )?
                .l()?;
            let name = env
                .call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])?
                .l()?;
            let intent = env
                .call_method(
                    &packages,
                    "getLaunchIntentForPackage",
                    "(Ljava/lang/String;)Landroid/content/Intent;",
                    &[JValue::Object(&name)],
                )?
                .l()?;
            env.call_method(
                &context,
                "startActivity",
                "(Landroid/content/Intent;)V",
                &[JValue::Object(&intent)],
            )?;
            Ok(())
        });
        if let Err(error) = started {
            tracing::warn!("The app could not be put in front: {error}");
        }
    }
}
