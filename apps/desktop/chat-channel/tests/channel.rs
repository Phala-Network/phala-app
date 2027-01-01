//! The channel against a service on test hardware, over a real socket.

mod service;

use chat_channel::{Channel, ChannelError, Credential, GatewayRelease, Reply, Request, Verifier};
use service::{Fault, Service};

fn channel(service: &Service) -> Channel {
    with_release(service, &service.release)
}

fn with_release(service: &Service, release: &str) -> Channel {
    let release = GatewayRelease::parse(release.as_bytes()).unwrap();
    let verifier = Verifier::new(vec![release])
        .with_test_root(service.collateral.clone(), service.root.clone());
    Channel::new(&service.origin, verifier).unwrap()
}

async fn get(channel: &Channel, path: &str) -> Result<Reply, ChannelError> {
    send(channel, path, &[], Vec::new()).await
}

async fn send(
    channel: &Channel,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> Result<Reply, ChannelError> {
    let headers = [&[("x-access-secret", "secret")], headers].concat();
    let text = |(name, value): &(&str, &str)| (name.to_string(), value.to_string());
    let request = Request {
        method: "GET".to_owned(),
        path: path.to_owned(),
        headers: headers.iter().map(text).collect(),
        body,
    };
    let credential = Credential {
        issuer: "phala".to_owned(),
        token: "token".to_owned().into(),
    };
    channel.send(&request, Some(&credential)).await
}

async fn text(mut reply: Reply) -> Result<String, ChannelError> {
    let mut all = Vec::new();
    while let Some(piece) = reply.read().await? {
        all.extend(piece);
    }
    Ok(String::from_utf8(all).unwrap())
}

fn passed(channel: &Channel) -> Vec<(&'static str, bool)> {
    let proof = channel.proof().unwrap();
    let checks = proof.checks.iter();
    checks.map(|check| (check.id, check.passed)).collect()
}

const REPORT: &str = "GET /v1/aci/attestation signed out";
const HELLO: &str = "GET /hello phala token secret";

#[tokio::test]
async fn a_request_is_signed_in_inside_the_seal_of_a_verified_service() {
    let service = Service::start().await;
    let channel = channel(&service);
    for _ in 0..2 {
        let reply = get(&channel, "/hello").await.unwrap();
        assert_eq!(text(reply).await.unwrap(), "hello");
    }
    // One check for both requests, and without the credential.
    assert_eq!(service.seen(), [REPORT, HELLO, HELLO]);
    let all = [("hardware", true), ("release", true), ("key", true)];
    assert_eq!(passed(&channel), all);
}

#[tokio::test]
async fn a_service_that_is_not_verified_gets_nothing() {
    for (fault, failed) in [
        (Fault::Hardware, "hardware"),
        (Fault::Nonce, "hardware"),
        (Fault::Expired, "hardware"),
        (Fault::Key, "key"),
    ] {
        let service = Service::start().await;
        service.set(fault);
        let channel = channel(&service);
        let sent = get(&channel, "/hello").await;
        assert!(
            matches!(sent, Err(ChannelError::Attestation(_))),
            "{fault:?}"
        );
        assert!(passed(&channel).contains(&(failed, false)), "{fault:?}");
        assert_eq!(service.seen(), [REPORT]);

        // It is asked again, so a service that is repaired works.
        service.set(Fault::None);
        assert!(get(&channel, "/hello").await.is_ok());
    }

    let service = Service::start().await;
    let other = service.release.replace("\"vcpus\":4", "\"vcpus\":8");
    assert_ne!(other, service.release);
    let channel = with_release(&service, &other);
    assert!(get(&channel, "/hello").await.is_err());
    let only = [("hardware", true), ("release", false), ("key", true)];
    assert_eq!(passed(&channel), only);
    assert_eq!(service.seen(), [REPORT]);
}

#[tokio::test]
async fn an_answer_arrives_as_it_is_written_and_whole() {
    let service = Service::start().await;
    let channel = channel(&service);
    let mut reply = get(&channel, "/endless").await.unwrap();
    assert_eq!(reply.read().await.unwrap().unwrap(), b"word ");
    drop(reply);
    let long = text(get(&channel, "/long").await.unwrap()).await.unwrap();
    assert_eq!(long, service::long());
}

#[tokio::test]
async fn the_size_of_a_request_does_not_show_its_length() {
    let service = Service::start().await;
    let channel = channel(&service);
    for length in [0, 1, 3000, 5000, 7000, 20_000, 30_000] {
        let body = vec![b'x'; length];
        let reply = send(&channel, "/hello", &[], body).await.unwrap();
        assert_eq!(text(reply).await.unwrap(), "hello");
    }
    // The question for the report too, which is first.
    let sizes = service.sizes();
    let [small, medium, large] = [sizes[0], sizes[4], sizes[6]];
    assert!(small < medium && medium < large);
    let expected = [small, small, small, small, medium, medium, large, large];
    assert_eq!(sizes, expected);
}

#[tokio::test]
async fn zeros_after_the_content_are_not_part_of_it() {
    let service = Service::start().await;
    let channel = channel(&service);
    let whole = service::long();
    let blob = async |size: &str| {
        let path = format!("/blob/{size}");
        text(send(&channel, &path, &[("accept-padding", "?1")], Vec::new()).await?).await
    };
    assert_eq!(blob(&whole.len().to_string()).await.unwrap(), whole);
    assert_eq!(blob("0").await.unwrap(), "");
    for size in ["9999999", "-1", "many"] {
        assert_eq!(
            blob(size).await,
            Err(ChannelError::InvalidResponse),
            "{size}"
        );
    }
}

#[tokio::test]
async fn an_answer_that_was_cut_or_changed_is_an_error() {
    for (fault, expected) in [
        (Fault::Cut, ChannelError::Incomplete),
        (Fault::Tampered, ChannelError::InvalidResponse),
    ] {
        let service = Service::start().await;
        let channel = channel(&service);
        channel.confirm().await.unwrap();
        service.set(fault);
        let answer = match get(&channel, "/hello").await {
            Ok(reply) => text(reply).await,
            Err(error) => Err(error),
        };
        assert_eq!(answer, Err(expected));
    }
}

#[tokio::test]
async fn a_request_the_service_refused_to_open_is_not_sent_again() {
    let service = Service::start().await;
    let channel = channel(&service);
    channel.confirm().await.unwrap();
    service.set(Fault::KeyRefused);
    let sent = get(&channel, "/hello").await;
    assert_eq!(sent.err(), Some(ChannelError::OhttpKey));
    service.set(Fault::None);
    assert!(get(&channel, "/hello").await.is_ok());
    // The key was confirmed again, for the later request alone.
    assert_eq!(service.seen(), [REPORT, REPORT, HELLO]);
}

#[tokio::test]
async fn a_proof_holds_until_its_keys_expire() {
    let service = Service::start().await;
    let channel = channel(&service);
    service.set(Fault::Brief);
    channel.confirm().await.unwrap();
    let first = channel.proof().unwrap().at;
    channel.confirm().await.unwrap();
    assert_eq!(channel.proof().unwrap().at, first);
    assert_eq!(service.seen(), [REPORT]);
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    channel.confirm().await.unwrap();
    assert!(channel.proof().unwrap().at > first);
    assert_eq!(service.seen(), [REPORT, REPORT]);
}

#[tokio::test]
async fn a_service_that_stays_silent_is_given_up() {
    let service = Service::start().await;
    let channel = channel(&service);
    channel.confirm().await.unwrap();
    service.set(Fault::Silent);
    // Waits pass at once, as nothing else happens.
    tokio::time::pause();
    let sent = get(&channel, "/hello").await;
    assert_eq!(sent.err(), Some(ChannelError::Network));
}

#[tokio::test]
async fn a_device_with_a_slow_clock_still_works() {
    let service = Service::start().await;
    service.set(Fault::Clock);
    assert!(get(&channel(&service), "/hello").await.is_ok());
}

#[tokio::test]
async fn an_address_or_header_that_would_leak_is_refused() {
    for address in ["http://chat.example", "http://127.0.0.1.example", "chat"] {
        assert!(Channel::new(address, Verifier::new(Vec::new())).is_err());
    }
    let service = Service::start().await;
    let request = Request {
        method: "GET".to_owned(),
        path: "/hello".to_owned(),
        headers: vec![("Authorization".to_owned(), "Bearer other".to_owned())],
        body: Vec::new(),
    };
    let sent = channel(&service).send(&request, None).await;
    assert!(matches!(sent, Err(ChannelError::UnsupportedRequest(_))));
    assert!(service.seen().is_empty());
}
