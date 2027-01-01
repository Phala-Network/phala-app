//! The hardware vendor of the test: its certificates, what it publishes about
//! them, and quotes that they sign.

use std::sync::Arc;

use aws_lc_rs::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _},
};
use axum::{
    Router,
    http::{HeaderMap, HeaderValue, StatusCode, Uri},
    response::IntoResponse,
};
use rcgen::{
    BasicConstraints, CertificateParams, CertificateRevocationListParams, CustomExtension, DnType,
    IsCa, Issuer, KeyIdMethod, KeyPair, KeyUsagePurpose, PKCS_ECDSA_P256_SHA256, SerialNumber,
    date_time_ymd,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use x509_parser::prelude::{FromDer, Pem, X509Certificate};

pub(crate) const QUOTE: &[u8] =
    include_bytes!("../../aci-client/src/aci/verifier/fixtures/tdx-lite-v1.quote");
/// What the vendor published about the machine of that quote.
const COLLATERAL: &str =
    include_str!("../../../../tests/fixtures/dstack/tdx-lite-v1-attest-collateral.json");
/// The extension with a machine's own security versions.
const SGX_EXTENSION: &[u64] = &[1, 2, 840, 113741, 1, 13, 1];

// Where things are in a v4 quote.
const SIGNED: usize = 632;
const RTMR3: usize = 520;
const REPORT_DATA: usize = 568;
const QE_REPORT: usize = 770;
const QE_REPORT_LENGTH: usize = 384;
const QE_REPORT_DATA: usize = 320;
/// The length of the authentication data, then the data.
const AUTH_DATA: usize = 1218;
const AUTH_DATA_LENGTH: usize = 34;

#[derive(Clone)]
pub struct Vendor(Arc<Made>);

struct Made {
    root: Vec<u8>,
    /// The certificates of a machine's key, up to the root.
    machine_chain: String,
    machine_key: EcdsaKeyPair,
    quoting_key: EcdsaKeyPair,
    published: Published,
}

struct Published {
    platform_chain: String,
    signer_chain: String,
    root_crl: Vec<u8>,
    platform_crl: Vec<u8>,
    machines: String,
    quoting: String,
}

impl Default for Vendor {
    fn default() -> Self {
        Self::new()
    }
}

impl Vendor {
    pub fn new() -> Self {
        Self::dated("2026-01-01T00:00:00Z", "2099-01-01T00:00:00Z")
    }

    /// Its statements about machines hold between these times.
    pub fn dated(issued: &str, until: &str) -> Self {
        let recorded: Value = serde_json::from_str(COLLATERAL).expect("the recorded collateral");
        let text = |name: &str| recorded[name].as_str().expect("a recorded text").to_owned();

        let root_key = key();
        let root = authority("Test Root CA");
        let root_certificate = root.self_signed(&root_key).expect("a certificate");
        let root_issuer = Issuer::from_params(&root, &root_key);

        // The name says which of the vendor's two lists a machine is in.
        let platform_key = key();
        let platform = authority("Test PCK Platform CA");
        let platform_certificate = platform.signed_by(&platform_key, &root_issuer);
        let platform_certificate = platform_certificate.expect("a certificate");
        let platform_issuer = Issuer::from_params(&platform, &platform_key);

        let signer_key = key();
        let signer = named("Test TCB Signing").signed_by(&signer_key, &root_issuer);
        let signer = signer.expect("a certificate");

        let machine_key = key();
        let mut machine = named("Test PCK Certificate");
        machine.custom_extensions = vec![recorded_versions(&text("pck_certificate_chain"))];
        let machine = machine.signed_by(&machine_key, &platform_issuer);
        let machine = machine.expect("a certificate");

        let signer_key = signing(&signer_key);
        let publish = |name: &str, member: &str| {
            let mut published: Value = serde_json::from_str(&text(name)).expect("recorded JSON");
            published["issueDate"] = issued.into();
            published["nextUpdate"] = until.into();
            let published = published.to_string();
            let signature = hex::encode(sign(&signer_key, published.as_bytes()));
            format!(r#"{{"{member}":{published},"signature":"{signature}"}}"#)
        };
        Self(Arc::new(Made {
            root: root_certificate.der().to_vec(),
            machine_chain: [&machine, &platform_certificate, &root_certificate]
                .map(rcgen::Certificate::pem)
                .concat(),
            machine_key: signing(&machine_key),
            quoting_key: signing(&key()),
            published: Published {
                platform_chain: platform_certificate.pem() + &root_certificate.pem(),
                signer_chain: signer.pem() + &root_certificate.pem(),
                root_crl: nothing_revoked(&root_issuer),
                platform_crl: nothing_revoked(&platform_issuer),
                machines: publish("tcb_info", "tcbInfo"),
                quoting: publish("qe_identity", "enclaveIdentity"),
            },
        }))
    }

    /// The root certificate (DER) that all of this leads to.
    pub fn root(&self) -> &[u8] {
        &self.0.root
    }

    /// The recorded quote with these contents, signed again.
    pub(crate) fn sign(&self, rtmr3: [u8; 48], report_data: [u8; 64]) -> Vec<u8> {
        let made = &self.0;
        let quoting_key = &made.quoting_key.public_key().as_ref()[1..];
        let auth_data = &QUOTE[AUTH_DATA..AUTH_DATA + AUTH_DATA_LENGTH];

        let mut signed = QUOTE[..SIGNED].to_vec();
        signed[RTMR3..RTMR3 + 48].copy_from_slice(&rtmr3);
        signed[REPORT_DATA..REPORT_DATA + 64].copy_from_slice(&report_data);

        let mut quoting = QUOTE[QE_REPORT..QE_REPORT + QE_REPORT_LENGTH].to_vec();
        let vouched = Sha256::new()
            .chain_update(quoting_key)
            .chain_update(&auth_data[2..])
            .finalize();
        quoting[QE_REPORT_DATA..].fill(0);
        quoting[QE_REPORT_DATA..QE_REPORT_DATA + 32].copy_from_slice(&vouched);

        let certified = [
            &quoting[..],
            &sign(&made.machine_key, &quoting),
            auth_data,
            &data(5, made.machine_chain.as_bytes()),
        ]
        .concat();
        let signature = [
            &sign(&made.quoting_key, &signed)[..],
            quoting_key,
            &data(6, &certified),
        ]
        .concat();
        [&signed[..], &length(&signature), &signature].concat()
    }

    /// Serves what the vendor publishes, to browsers too, and returns the address.
    pub async fn serve(&self, listener: tokio::net::TcpListener) -> std::io::Result<String> {
        let address = listener.local_addr()?;
        let vendor = self.clone();
        let router = Router::new().fallback(async move |uri: Uri| vendor.answer(uri.path()));
        tokio::spawn(async move { axum::serve(listener, router).await });
        Ok(format!("http://{address}"))
    }

    fn answer(&self, path: &str) -> axum::response::Response {
        let Published {
            platform_chain,
            signer_chain,
            root_crl,
            platform_crl,
            machines,
            quoting,
        } = &self.0.published;
        let (chain, body) = match path.rsplit("/v4/").next() {
            Some("pckcrl") => (
                Some(("sgx-pck-crl-issuer-chain", platform_chain)),
                platform_crl.clone(),
            ),
            Some("tcb") => (
                Some(("tcb-info-issuer-chain", signer_chain)),
                machines.clone().into(),
            ),
            Some("qe/identity") => (
                Some(("sgx-enclave-identity-issuer-chain", signer_chain)),
                quoting.clone().into(),
            ),
            Some("rootcacrl") => (None, hex::encode(root_crl).into()),
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        let mut headers = HeaderMap::new();
        for name in [
            "access-control-allow-origin",
            "access-control-expose-headers",
        ] {
            headers.insert(name, HeaderValue::from_static("*"));
        }
        if let Some((name, chain)) = chain {
            let chain = urlencoding::encode(chain).parse().expect("a header");
            headers.insert(name, chain);
        }
        (headers, body).into_response()
    }
}

fn key() -> KeyPair {
    KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).expect("a P-256 key")
}

fn signing(key: &KeyPair) -> EcdsaKeyPair {
    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &key.serialize_der())
        .expect("a P-256 key")
}

fn sign(key: &EcdsaKeyPair, message: &[u8]) -> Vec<u8> {
    let signature = key.sign(&SystemRandom::new(), message);
    signature.expect("a signature").as_ref().to_vec()
}

fn named(name: &str) -> CertificateParams {
    let mut params = CertificateParams::default();
    params.distinguished_name = rcgen::DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, name);
    params.not_before = date_time_ymd(2026, 1, 1);
    params.not_after = date_time_ymd(2099, 1, 1);
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params
}

fn authority(name: &str) -> CertificateParams {
    let mut params = named(name);
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params
}

fn nothing_revoked(issuer: &Issuer<'_, &KeyPair>) -> Vec<u8> {
    let list = CertificateRevocationListParams {
        this_update: date_time_ymd(2026, 1, 1),
        next_update: date_time_ymd(2099, 1, 1),
        crl_number: SerialNumber::from(1),
        issuing_distribution_point: None,
        revoked_certs: Vec::new(),
        key_identifier_method: KeyIdMethod::Sha256,
    };
    list.signed_by(issuer).expect("a list").der().to_vec()
}

/// The security versions of the recorded machine.
fn recorded_versions(chain: &str) -> CustomExtension {
    let first = Pem::iter_from_buffer(chain.as_bytes()).next();
    let first = first.expect("a certificate").expect("PEM");
    let (_, certificate) = X509Certificate::from_der(&first.contents).expect("a certificate");
    let extension = certificate
        .extensions()
        .iter()
        .find(|extension| {
            let oid = extension.oid.iter().expect("a short oid");
            oid.eq(SGX_EXTENSION.iter().copied())
        })
        .expect("the vendor's extension");
    CustomExtension::from_oid_content(SGX_EXTENSION, extension.value.to_vec())
}

fn length(bytes: &[u8]) -> [u8; 4] {
    u32::try_from(bytes.len())
        .expect("a short part")
        .to_le_bytes()
}

/// Certification data of this type.
fn data(kind: u16, bytes: &[u8]) -> Vec<u8> {
    [&kind.to_le_bytes()[..], &length(bytes), bytes].concat()
}
