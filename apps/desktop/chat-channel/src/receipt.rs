//! Who signed a gateway's receipt. What it must say about the reply is checked
//! for all clients in `src/nsh/chat/service/receipts.ts`.

use aci_client::aci::{
    keys::verify_receipt_signature, receipt::receipt_signing_input, verifier::CheckId,
};
use serde_json::Value;

use crate::{
    attest::{outcome, unchecked, Verifier},
    ChannelError,
};

impl Verifier {
    /// Why nobody can go by `receipt`. `report` is the gateway's, for `nonce`.
    /// An error when nothing speaks against it, but the hardware could not be
    /// checked now.
    pub async fn refute_receipt(
        &self,
        receipt: &Value,
        report: &[u8],
        nonce: &str,
    ) -> Result<Option<String>, ChannelError> {
        match self.check_receipt(receipt, report, nonce).await {
            Ok(None) => Ok(None),
            Ok(Some(unchecked)) => Err(unchecked),
            Err(reason) => Ok(Some(reason)),
        }
    }

    /// Gives what could not be checked, if nothing else is wrong.
    async fn check_receipt(
        &self,
        receipt: &Value,
        report: &[u8],
        nonce: &str,
    ) -> Result<Option<ChannelError>, String> {
        if receipt["api_version"] != "aci/1" {
            return Err("the receipt is of another version".to_owned());
        }
        let served_at = receipt["served_at"]
            .as_u64()
            .ok_or("the receipt has no time")?;
        // The report proved the key when the receipt was signed, and may have expired since:
        // below. The hardware is checked with the certificates of today, so at today's time.
        let now = crate::attest::now();
        let appraisal = self.appraise(report, nonce, now, true).await?;
        let unchecked = unchecked(&appraisal);
        let mut checks = vec![CheckId::Binding, CheckId::Provenance];
        if unchecked.is_none() {
            checks.insert(0, CheckId::Quote);
        }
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
            Some(Ok(signature)) if verify_receipt_signature(key, &signed, &signature) => {
                Ok(unchecked)
            }
            _ => Err("the receipt's signature is wrong".to_owned()),
        }
    }
}
