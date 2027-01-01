//! The same for web pages, which make the requests themselves.

use std::collections::BTreeMap;

use dcap_qvl::{
    collateral::{CollateralClient, PHALA_PCCS_URL},
    configs::DefaultConfig,
    http::{HttpClient, HttpResponse},
    QuoteCollateralV3,
};
use js_sys::{Array, Error, Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use crate::Root;

struct Page(Function);

impl Page {
    async fn ask(&self, url: &str) -> Result<HttpResponse, JsValue> {
        let asked: Promise = self.0.call1(&JsValue::NULL, &url.into())?.dyn_into()?;
        let answer = JsFuture::from(asked).await?;
        let field = |name: &str| Reflect::get(&answer, &name.into());
        let status = field("status")?.as_f64().ok_or("no status")?;
        let headers: Array = field("headers")?.dyn_into()?;
        let headers = headers.iter().filter_map(|pair| {
            let pair = Array::from(&pair);
            Some((pair.get(0).as_string()?, pair.get(1).as_string()?))
        });
        Ok(HttpResponse {
            status: status as u16,
            headers: headers.collect::<BTreeMap<_, _>>(),
            body: field("body")?.dyn_into::<Uint8Array>()?.to_vec(),
        })
    }
}

impl HttpClient for Page {
    async fn get(&self, url: &str) -> anyhow::Result<HttpResponse> {
        self.ask(url).await.map_err(|error| {
            let reason = match error.dyn_ref::<Error>() {
                Some(error) => String::from(error.message()),
                None => format!("{error:?}"),
            };
            anyhow::anyhow!("{url}: {reason}")
        })
    }
}

fn told(error: anyhow::Error) -> JsError {
    JsError::new(&format!("{error:#}"))
}

/// The vendor's statements about a quote, from `pccs` or else where Phala keeps them.
/// `get` answers an address with `{status, headers, body}`.
#[wasm_bindgen]
pub async fn collateral(
    pccs: Option<String>,
    quote: Vec<u8>,
    get: Function,
) -> Result<JsValue, JsError> {
    let pccs = pccs.unwrap_or_else(|| PHALA_PCCS_URL.to_owned());
    let client = CollateralClient::<DefaultConfig, _>::new(Page(get), pccs);
    let collateral = client.fetch(&quote).await.map_err(told)?;
    Ok(serde_wasm_bindgen::to_value(&collateral)?)
}

/// Whether a quote holds at `now` (Unix seconds), up to the vendor's root certificate.
#[wasm_bindgen]
pub fn verify(quote: &[u8], collateral: JsValue, now: u64) -> Result<JsValue, JsError> {
    check(&Root::vendor(), quote, collateral, now)
}

/// The same, up to a test's own root certificate (DER).
#[cfg(feature = "test-root")]
#[wasm_bindgen(js_name = verifyTo)]
pub fn verify_to(
    root: Vec<u8>,
    quote: &[u8],
    collateral: JsValue,
    now: u64,
) -> Result<JsValue, JsError> {
    check(&Root::of_test(root), quote, collateral, now)
}

fn check(root: &Root, quote: &[u8], collateral: JsValue, now: u64) -> Result<JsValue, JsError> {
    let collateral: QuoteCollateralV3 = serde_wasm_bindgen::from_value(collateral)?;
    let report = root.verify(quote, &collateral, now).map_err(told)?;
    Ok(serde_wasm_bindgen::to_value(&report)?)
}
