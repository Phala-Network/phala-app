//! Writes the identity of the Chat trial from packaging/trial/variant.json, which
//! its installers are made from too (scripts/stage-trial.mjs).

use std::{env, fs, path::Path};

fn main() {
    let variant = Path::new(env!("CARGO_MANIFEST_DIR")).join("../packaging/trial/variant.json");
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_TRIAL").is_none() {
        return;
    }
    println!("cargo:rerun-if-changed={}", variant.display());
    let variant: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(variant).expect("variant.json"))
            .expect("variant.json is valid JSON");
    let text = |name: &str| variant[name].as_str().expect(name).to_owned();
    let port = |name: &str| variant[name].as_u64().expect(name);
    let (name, slug, identifier) = (text("name"), text("slug"), text("identifier"));
    let environment = text("environment");
    let strings = [
        ("PRODUCT_NAME", name.clone()),
        ("INSTALL_NAME", name),
        ("APP_IDENTIFIER", identifier.clone()),
        ("DATA_IDENTIFIER", identifier.clone()),
        ("ACCOUNT_RETURN_URL", format!("{identifier}://oauth/return")),
        ("CONFIG_DIR_NAME", slug),
        ("HOME_OVERRIDE_ENV", format!("{environment}_HOME")),
        ("APP_DATA_OVERRIDE_ENV", format!("{environment}_DATA_DIR")),
        ("CONFIG_OVERRIDE_ENV", format!("{environment}_CONFIG_DIR")),
        ("DEBUG_ENV", format!("{environment}_DEBUG")),
    ];
    let ports = [
        ("LOCAL_API_PORT", port("localApiPort")),
        ("WEB_UI_PORT", port("webUiPort")),
    ];
    let constants: String = strings
        .map(|(name, value)| format!("pub const {name}: &str = {value:?};\n"))
        .into_iter()
        .chain(ports.map(|(name, value)| format!("pub const {name}: u16 = {value};\n")))
        .collect();
    let out = env::var_os("OUT_DIR").expect("OUT_DIR");
    fs::write(Path::new(&out).join("trial.rs"), constants).expect("trial.rs");
}
