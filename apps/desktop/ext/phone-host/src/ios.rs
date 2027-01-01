//! The iPhone calls that have no safe Rust form.

use std::{
    cell::RefCell,
    io,
    path::{Path, PathBuf},
    ptr::NonNull,
    sync::Mutex,
};

use block2::RcBlock;
use objc2::{
    rc::Retained,
    runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject},
    MainThreadMarker, MainThreadOnly,
};
use objc2_foundation::{
    NSArray, NSDate, NSDictionary, NSError, NSFileManager, NSNotification, NSNotificationCenter,
    NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL,
};
use objc2_local_authentication::{LAContext, LAPolicy};
use objc2_ui_kit::{
    UIApplicationDidBecomeActiveNotification, UIApplicationWillResignActiveNotification, UIColor,
    UIPasteboard, UIPasteboardOptionExpirationDate, UIPasteboardOptionLocalOnly, UIViewController,
    UIWindow, UIWindowLevelAlert,
};
use tokio::sync::oneshot;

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

/// Where the share extension leaves things for the app.
pub(crate) fn shared_folder() -> Option<PathBuf> {
    let group = NSString::from_str("group.com.phala.app");
    let url = NSFileManager::defaultManager()
        .containerURLForSecurityApplicationGroupIdentifier(&group)?;
    Some(PathBuf::from(url.path()?.to_string()).join("Shared"))
}

/// Not for the user's other devices, and gone after ten minutes.
#[allow(unsafe_code)]
pub(crate) fn copy_secret(text: &str) -> bool {
    let text = NSString::from_str(text);
    let text: &AnyObject = &text;
    let item =
        NSDictionary::from_slices(&[&*NSString::from_str("public.utf8-plain-text")], &[text]);
    let (yes, end) = (
        NSNumber::new_bool(true),
        NSDate::dateWithTimeIntervalSinceNow(600.0),
    );
    let (yes, end): (&AnyObject, &AnyObject) = (&yes, &end);
    // SAFETY: a type's name with its text, and what each option takes: a boolean and a date.
    unsafe {
        let options = NSDictionary::from_slices(
            &[
                UIPasteboardOptionLocalOnly,
                UIPasteboardOptionExpirationDate,
            ],
            &[yes, end],
        );
        UIPasteboard::generalPasteboard()
            .setItems_options(&NSArray::from_slice(&[&*item]), &options);
    }
    true
}

/// A face, a fingerprint or the passcode.
const OWNER: LAPolicy = LAPolicy::DeviceOwnerAuthentication;

#[allow(unsafe_code)]
pub(crate) async fn available() -> bool {
    // SAFETY: a context of its own, asked outside any reply.
    unsafe { LAContext::new().canEvaluatePolicy_error(OWNER) }.is_ok()
}

#[allow(unsafe_code)]
pub(crate) async fn unlock(reason: String) -> bool {
    let (sender, answer) = oneshot::channel();
    {
        let sender = Mutex::new(Some(sender));
        let reply = RcBlock::new(move |passed: Bool, _: *mut NSError| {
            if let Some(sender) = sender.lock().ok().and_then(|mut sender| sender.take()) {
                let _ = sender.send(passed.as_bool());
            }
        });
        // SAFETY: the reply holds nothing that is bound to a thread. The system
        // keeps the context until it has answered.
        unsafe {
            LAContext::new().evaluatePolicy_localizedReason_reply(
                OWNER,
                &NSString::from_str(&reason),
                &reply,
            );
        }
    }
    answer.await.unwrap_or(false)
}

/// An empty window over the app, shown while the app is not in use.
struct Cover {
    window: Retained<UIWindow>,
    observers: [Retained<ProtocolObject<dyn NSObjectProtocol>>; 2],
}

impl Drop for Cover {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        let center = NSNotificationCenter::defaultCenter();
        for observer in &self.observers {
            // SAFETY: this center made them.
            unsafe { center.removeObserver(observer.as_ref()) };
        }
        self.window.setHidden(true);
    }
}

thread_local! {
    /// On the main thread alone.
    static COVER: RefCell<Option<Cover>> = const { RefCell::new(None) };
}

/// The system takes the app switcher's picture after the app stops being in use.
pub(crate) fn cover(on: bool) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    COVER.with_borrow_mut(|cover| {
        if !on {
            *cover = None;
        } else if cover.is_none() {
            *cover = make_cover(mtm);
        }
        cover.is_some() == on
    })
}

#[allow(unsafe_code)]
fn make_cover(mtm: MainThreadMarker) -> Option<Cover> {
    let scene = nsh_platform_ios::presenting_controller(mtm)?
        .view()?
        .window()?
        .windowScene()?;
    let window = UIWindow::initWithWindowScene(UIWindow::alloc(mtm), &scene);
    let controller = UIViewController::new(mtm);
    controller
        .view()?
        .setBackgroundColor(Some(&UIColor::systemBackgroundColor()));
    window.setRootViewController(Some(&controller));
    // SAFETY: constants of UIKit.
    let (level, resigns, returns) = unsafe {
        (
            UIWindowLevelAlert,
            UIApplicationWillResignActiveNotification,
            UIApplicationDidBecomeActiveNotification,
        )
    };
    window.setWindowLevel(level);
    let on = |name, hidden| {
        let window = window.clone();
        let block = RcBlock::new(move |_: NonNull<NSNotification>| window.setHidden(hidden));
        // SAFETY: UIKit posts both on the main thread, where the window lives,
        // and without a queue the block runs on the thread that posts.
        unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(name),
                None,
                None,
                &block,
            )
        }
    };
    let observers = [on(resigns, false), on(returns, true)];
    Some(Cover { window, observers })
}
