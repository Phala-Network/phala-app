//! Compiles the Swift files: Apple gives SpeechAnalyzer to Swift alone.

use std::{env, path::Path, process::Command};

fn main() {
    let sources = ["src/speech.swift", "src/voices.swift"];
    for source in sources {
        println!("cargo:rerun-if-changed={source}");
    }
    if env::var("CARGO_CFG_TARGET_VENDOR").as_deref() != Ok("apple") {
        return;
    }
    let of = |name: &str| env::var(name).expect(name);
    let simulator = of("CARGO_CFG_TARGET_ABI") == "sim";
    let (sdk, system, version) = match (of("CARGO_CFG_TARGET_OS").as_str(), simulator) {
        ("macos", _) => (
            "macosx",
            "macosx",
            oldest("MACOSX_DEPLOYMENT_TARGET", "14.0"),
        ),
        (_, false) => (
            "iphoneos",
            "ios",
            oldest("IPHONEOS_DEPLOYMENT_TARGET", "15.0"),
        ),
        (_, true) => (
            "iphonesimulator",
            "ios",
            oldest("IPHONEOS_DEPLOYMENT_TARGET", "15.0"),
        ),
    };
    let arch = match of("CARGO_CFG_TARGET_ARCH").as_str() {
        "aarch64" => "arm64".to_owned(),
        other => other.to_owned(),
    };
    let suffix = if simulator { "-simulator" } else { "" };
    let out = of("OUT_DIR");
    let library = Path::new(&out).join("libapple_speech_swift.a");
    let done = Command::new("xcrun")
        .args([
            "--sdk",
            sdk,
            "swiftc",
            "-swift-version",
            "5",
            "-O",
            "-parse-as-library",
        ])
        .args([
            "-emit-library",
            "-static",
            "-module-name",
            "apple_speech_swift",
        ])
        .args([
            "-target",
            &format!("{arch}-apple-{system}{version}{suffix}"),
        ])
        .args(sources)
        .arg("-o")
        .arg(library)
        .status();
    assert!(done.is_ok_and(|status| status.success()), "swiftc failed");
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-lib=static=apple_speech_swift");
    // Swift's own parts for older systems, which its objects ask the linker for.
    let swiftc = Command::new("xcrun").args(["--find", "swiftc"]).output();
    let swiftc = String::from_utf8(swiftc.expect("xcrun").stdout).expect("a path");
    let toolchain = Path::new(swiftc.trim())
        .ancestors()
        .nth(2)
        .expect("a toolchain");
    let libraries = toolchain.join("lib/swift").join(sdk);
    println!("cargo:rustc-link-search=native={}", libraries.display());
}

/// The oldest system that the app runs on.
fn oldest(name: &str, default: &str) -> String {
    println!("cargo:rerun-if-env-changed={name}");
    env::var(name).unwrap_or_else(|_| default.to_owned())
}
