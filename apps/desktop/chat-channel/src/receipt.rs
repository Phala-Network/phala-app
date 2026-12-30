//! Whether a gateway's receipt proves where a reply was made. The service
//! compares the receipt with the reply; this checks who signed it.

use aci_client::aci::{
    keys::verify_receipt_signature, receipt::receipt_signing_input, verifier::CheckId,
};
use serde_json::Value;

use crate::attest::{outcome, Verifier};

impl Verifier {
    /// Why `receipt` proves nothing. `report` is the gateway's, for `nonce`.
    pub async fn refute_receipt(
        &self,
        receipt: &Value,
        report: &[u8],
        nonce: &str,
    ) -> Option<String> {
        self.check_receipt(receipt, report, nonce).await.err()
    }

    async fn check_receipt(
        &self,
        receipt: &Value,
        report: &[u8],
        nonce: &str,
    ) -> Result<(), String> {
        if receipt["api_version"] != "aci/1" {
            return Err("the receipt is of another version".to_owned());
        }
        let served_at = receipt["served_at"]
            .as_u64()
            .ok_or("the receipt has no time")?;
        // The report proved the key when the receipt was signed, and may have expired since.
        let now = served_at.min(crate::attest::now());
        let appraisal = self.appraise(report, nonce, now).await?;
        let checks = [
            CheckId::Quote,
            CheckId::Binding,
            CheckId::Expiry,
            CheckId::Provenance,
        ];
        let (passed, detail) = outcome(&appraisal, &checks);
        if !passed {
            return Err(detail);
        }
        let gateway = appraisal.identity.ok_or("the report has no keyset")?;
        if receipt["workload_keyset_digest"] != gateway.keyset_digest.as_str() {
            return Err("the receipt names another gateway".to_owned());
        }
        if served_at >= gateway.keyset.not_after {
            return Err("the gateway's keys had expired".to_owned());
        }
        let mut keys = gateway.keyset.receipt_signing_keys.iter();
        let key = keys
            .find(|key| receipt["key_id"] == key.key_id.as_str())
            .ok_or("the report does not list the receipt's key")?;
        let signature = receipt["signature"].as_str().map(hex::decode);
        let signed = receipt_signing_input(receipt).map_err(|error| error.to_string())?;
        match signature {
            Some(Ok(signature)) if verify_receipt_signature(key, &signed, &signature) => Ok(()),
            _ => Err("the receipt's signature is wrong".to_owned()),
        }
    }
}
