//! The check of a quote up to the hardware vendor's root: `dcap-qvl`, with a
//! stricter comparison of dates and issuer. Installed apps and the web app
//! both use this one.

use anyhow::{ensure, Context, Result};
pub use dcap_qvl;
use dcap_qvl::{
    configs::RustCryptoConfig,
    quote::Quote,
    verify::{QuoteVerifier, VerifiedReport},
    QuoteCollateralV3,
};
use x509_cert::{crl::CertificateList, der::Decode, ext::pkix::KeyUsage, Certificate};

#[cfg(all(feature = "test-root", not(debug_assertions)))]
compile_error!("`test-root` trusts hardware that a test made: it is for tests only");

#[cfg(target_arch = "wasm32")]
mod web;

/// The certificate that every proof has to lead to: the hardware vendor's.
pub struct Root(QuoteVerifier<RustCryptoConfig>);

impl Root {
    pub fn vendor() -> Self {
        Self(QuoteVerifier::new_prod().with_config())
    }

    /// A test's own (DER), in the vendor's place.
    #[cfg(feature = "test-root")]
    pub fn of_test(certificate: Vec<u8>) -> Self {
        Self(QuoteVerifier::new_with_config(certificate))
    }

    /// Whether `quote` holds at `now` (Unix seconds) by the vendor's statements in `collateral`.
    pub fn verify(
        &self,
        quote: &[u8],
        collateral: &QuoteCollateralV3,
        now: u64,
    ) -> Result<VerifiedReport> {
        let report = self.0.verify(quote, collateral, now)?;
        compare(quote, collateral, now)?;
        Ok(report)
    }
}

/// It can only refuse more.
fn compare(quote: &[u8], collateral: &QuoteCollateralV3, now: u64) -> Result<()> {
    for list in [&collateral.root_ca_crl, &collateral.pck_crl] {
        let list: CertificateList =
            CertificateList::from_der(list).context("Failed to parse a CRL")?;
        // RFC 5280, 5.1.2.4.
        let begins = list.tbs_cert_list.this_update.to_unix_duration().as_secs();
        ensure!(begins <= now, "CRL is not yet valid");
    }
    let processor = match &collateral.pck_certificate_chain {
        Some(chain) => chain.as_bytes().to_vec(),
        None => Quote::parse(quote)?.raw_cert_chain()?.to_vec(),
    };
    for chain in [
        processor.as_slice(),
        collateral.tcb_info_issuer_chain.as_bytes(),
        collateral.qe_identity_issuer_chain.as_bytes(),
    ] {
        for issuer in pem::parse_many(chain)?.iter().skip(1) {
            let issuer = Certificate::from_der(issuer.contents())
                .context("Failed to parse an issuer's certificate")?;
            // RFC 5280, 6.1.4 (n): without the extension every use is allowed.
            let usage = issuer.tbs_certificate().get_extension::<KeyUsage>()?;
            ensure!(
                usage.is_none_or(|(_, usage)| usage.key_cert_sign()),
                "An issuer is not allowed to sign certificates"
            );
        }
    }
    Ok(())
}
