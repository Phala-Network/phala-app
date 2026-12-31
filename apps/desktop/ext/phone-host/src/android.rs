//! What the Android parts share.

use nsh::jni::{
    errors::Result,
    objects::{JObject, JValue},
    JNIEnv,
};

pub(crate) fn context() -> JObject<'static> {
    // SAFETY: NSH sets the process's application context, a global
    // reference it never deletes, before a module's code runs.
    #[allow(unsafe_code)]
    unsafe {
        JObject::from_raw(ndk_context::android_context().context().cast())
    }
}

/// One of the system's services, by the name that `Context` has for it.
pub(crate) fn system_service<'a>(env: &mut JNIEnv<'a>, name: &str) -> Result<JObject<'a>> {
    let name = env.new_string(name)?;
    env.call_method(
        context(),
        "getSystemService",
        "(Ljava/lang/String;)Ljava/lang/Object;",
        &[JValue::Object(&name)],
    )?
    .l()
}
