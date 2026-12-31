//! Recorded proofs of real machines, and of samples with a root certificate of
//! their own: good ones, and each kind that is refused. chat-web/hardware.test.mjs
//! asks the web app's build the same.

use flate2::read::GzDecoder;
use hardware_check::Root;
use serde::Deserialize;
use serde_json::{Map, Value};

#[derive(Deserialize)]
struct Recorded {
    proofs: Vec<Proof>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Proof {
    name: String,
    quote: String,
    collateral: Map<String, Value>,
    /// The vendor's when missing.
    root: Option<String>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    proof: usize,
    /// In place of the proof's, as is `collateral`, where `null` leaves one out.
    quote: Option<String>,
    collateral: Map<String, Value>,
    now: u64,
    /// Nothing when it is refused.
    accepted: Option<Accepted>,
}

#[derive(Debug, Deserialize, PartialEq)]
struct Accepted {
    status: String,
    advisories: Vec<String>,
}

fn answer(proof: &Proof, case: &Case) -> Option<Accepted> {
    let mut collateral = proof.collateral.clone();
    collateral.extend(case.collateral.clone());
    collateral.retain(|_, value| !value.is_null());
    let collateral = serde_json::from_value(collateral.into()).ok()?;
    let root = match &proof.root {
        Some(root) => Root::of_test(hex::decode(root).unwrap()),
        None => Root::vendor(),
    };
    let quote = hex::decode(case.quote.as_ref().unwrap_or(&proof.quote)).unwrap();
    let report = root.verify(&quote, &collateral, case.now).ok()?;
    if proof.name == "gateway" {
        // What the machine measured and stated stands at these places of its quote.
        let machine = report.report.as_td10().unwrap();
        let measured = [
            &machine.mr_td[..],
            &machine.rt_mr0,
            &machine.rt_mr1,
            &machine.rt_mr2,
            &machine.rt_mr3,
            &machine.report_data,
        ];
        let quoted = [&quote[184..232], &quote[376..632]];
        assert_eq!(measured.concat(), quoted.concat());
    }
    let mut advisories = report.advisory_ids;
    advisories.sort();
    let status = report.status;
    Some(Accepted { status, advisories })
}

#[test]
fn every_recorded_proof_gets_its_answer() {
    let recorded = GzDecoder::new(&include_bytes!("cases.json.gz")[..]);
    let Recorded { proofs, cases } = serde_json::from_reader(recorded).unwrap();
    for case in &cases {
        let proof = &proofs[case.proof];
        let answer = answer(proof, case);
        assert_eq!(answer, case.accepted, "{}: {}", proof.name, case.name);
    }
}
