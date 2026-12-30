//! The channel against the mock service over a real socket.

mod mock;

use std::time::Duration;

use mock::{Fault, Service, TOKEN};
use phone_host::{
    attest::{mock::MockAttestor, NoVerifier},
    channel::{Channel, ChannelError, Credential, Reply, Request},
};

const RUN: &str = "/v1/runs/01941a00-0000-7000-8000-000000000005";

async fn serve() -> (Service, String) {
    let service = Service::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let router = service.router();
    tokio::spawn(async move { axum::serve(listener, router).await });
    (service, origin)
}

fn channel(origin: &str) -> Channel {
    Channel::new(origin, Box::new(MockAttestor)).unwrap()
}

fn credential() -> Credential {
    Credential {
        issuer: "phala".to_owned(),
        token: TOKEN.to_owned().into(),
    }
}

async fn send(
    channel: &Channel,
    method: &str,
    path: &str,
    body: &str,
) -> Result<Reply, ChannelError> {
    let request = Request {
        method: method.to_owned(),
        path: path.to_owned(),
        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
        body: body.into(),
    };
    channel.send(&request, Some(&credential())).await
}

async fn text(mut reply: Reply) -> Result<String, ChannelError> {
    let mut all = Vec::new();
    while let Some(piece) = reply.read().await? {
        all.extend(piece);
    }
    Ok(String::from_utf8(all).unwrap())
}

#[tokio::test]
async fn a_request_is_signed_in_inside_the_seal_of_a_verified_service() {
    let (service, origin) = serve().await;
    let channel = channel(&origin);
    let reply = send(&channel, "GET", "/v1/session", "").await.unwrap();
    assert_eq!(reply.status, 200);
    assert!(text(reply).await.unwrap().contains("account_id"));
    let reply = send(&channel, "GET", "/v1/models", "").await.unwrap();
    assert!(text(reply).await.unwrap().contains("mock/short"));
    // One check for both requests, and without the credential.
    let line = |line: &str, credential| (line.to_owned(), credential);
    assert_eq!(
        service.seen(),
        [
            line("GET /v1/aci/attestation", false),
            line("GET /v1/session", true),
            line("GET /v1/models", true),
        ]
    );
}

#[tokio::test]
async fn a_service_that_is_not_verified_gets_nothing() {
    for fault in [Fault::Hardware, Fault::Nonce, Fault::Key] {
        let (service, origin) = serve().await;
        service.set_fault(fault);
        let channel = channel(&origin);
        let sent = send(&channel, "PUT", RUN, r#"{"model":"mock/short"}"#).await;
        assert!(
            matches!(sent, Err(ChannelError::Attestation(_))),
            "{fault:?}"
        );
        assert_eq!(
            service.seen(),
            [("GET /v1/aci/attestation".to_owned(), false)]
        );

        // It is asked again, so a service that is repaired works.
        service.set_fault(Fault::None);
        assert!(send(&channel, "GET", "/v1/session", "").await.is_ok());
    }

    let (service, origin) = serve().await;
    let channel = Channel::new(&origin, Box::new(NoVerifier)).unwrap();
    let sent = send(&channel, "GET", "/v1/session", "").await;
    assert!(matches!(sent, Err(ChannelError::Attestation(_))));
    assert!(service.seen().iter().all(|(_, credential)| !credential));
}

#[tokio::test]
async fn a_reply_streams_goes_on_without_the_phone_and_can_be_stopped() {
    let (_service, origin) = serve().await;
    let channel = channel(&origin);
    let started = send(&channel, "PUT", RUN, r#"{"model":"mock/slow"}"#).await;
    assert_eq!(started.unwrap().status, 201);
    let again = send(&channel, "PUT", RUN, r#"{"model":"mock/slow"}"#).await;
    assert_eq!(again.unwrap().status, 200);

    let events = format!("{RUN}/events");
    let mut reply = send(&channel, "GET", &events, "").await.unwrap();
    let first = reply.read().await.unwrap().unwrap();
    assert!(String::from_utf8(first).unwrap().contains("第0句"));
    drop(reply);

    tokio::time::sleep(Duration::from_secs(1)).await;
    let mut reply = send(&channel, "GET", &format!("{events}?after=1"), "")
        .await
        .unwrap();
    let missed = String::from_utf8(reply.read().await.unwrap().unwrap()).unwrap();
    assert!(missed.contains("snapshot"), "{missed}");

    let stopped = send(&channel, "POST", &format!("{RUN}/cancel"), "").await;
    assert!(text(stopped.unwrap()).await.unwrap().contains("stopped"));
    assert!(text(reply).await.unwrap().contains("stopped"));
}

#[tokio::test]
async fn a_long_reply_arrives_whole() {
    let (_service, origin) = serve().await;
    let channel = channel(&origin);
    send(&channel, "PUT", RUN, r#"{"model":"mock/long"}"#)
        .await
        .unwrap();
    let reply = send(&channel, "GET", &format!("{RUN}/events"), "").await;
    let all = text(reply.unwrap()).await.unwrap();
    for word in [0, 10_000, 19_999] {
        assert!(all.contains(&format!("第{word}句 hello world. ")));
    }
    assert!(all.contains("done"));
}

#[tokio::test]
async fn an_answer_that_was_cut_or_changed_is_an_error() {
    for (fault, expected) in [
        (Fault::Cut, ChannelError::Incomplete),
        (Fault::Tampered, ChannelError::InvalidResponse),
    ] {
        let (service, origin) = serve().await;
        let channel = channel(&origin);
        channel.confirm().await.unwrap();
        service.set_fault(fault);
        let answer = match send(&channel, "GET", "/v1/models", "").await {
            Ok(reply) => text(reply).await,
            Err(error) => Err(error),
        };
        assert_eq!(answer, Err(expected));
    }
}

#[tokio::test]
async fn a_request_the_service_refused_to_open_is_not_sent_again() {
    let (service, origin) = serve().await;
    let channel = channel(&origin);
    channel.confirm().await.unwrap();
    service.set_fault(Fault::KeyRefused);
    let sent = send(&channel, "GET", "/v1/models", "").await;
    assert_eq!(sent.err(), Some(ChannelError::OhttpKey));
    service.set_fault(Fault::None);
    assert!(send(&channel, "GET", "/v1/models", "").await.is_ok());
    let checks = service.seen().iter().filter(|(_, sent)| !sent).count();
    assert_eq!(checks, 2, "the key is confirmed again");
}

#[tokio::test]
async fn a_phone_with_a_slow_clock_still_works() {
    let (service, origin) = serve().await;
    service.set_fault(Fault::Clock);
    let reply = send(&channel(&origin), "GET", "/v1/session", "").await;
    assert_eq!(reply.unwrap().status, 200);
}

#[tokio::test]
async fn an_address_or_header_that_would_leak_is_refused() {
    for address in ["http://chat.example", "http://127.0.0.1.example", "chat"] {
        assert!(Channel::new(address, Box::new(MockAttestor)).is_err());
    }
    let (service, origin) = serve().await;
    let request = Request {
        method: "GET".to_owned(),
        path: "/v1/session".to_owned(),
        headers: vec![("Authorization".to_owned(), "Bearer other".to_owned())],
        body: Vec::new(),
    };
    let sent = channel(&origin).send(&request, None).await;
    assert!(matches!(sent, Err(ChannelError::UnsupportedRequest(_))));
    assert!(service.seen().is_empty());
}
