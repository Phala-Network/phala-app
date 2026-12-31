//! From the signed list to the channel: what a `chat-*` entry lets through.

#[path = "../../aci-client/tests/list_host/mod.rs"]
#[allow(dead_code)]
mod list_host;
#[allow(dead_code)]
mod service;

use chat_channel::{Channel, ChannelError, Request, Verifier};
use list_host::{Edition, Host, STABLE};
use service::Service;

#[tokio::test]
async fn only_a_service_whose_release_is_on_the_signed_list_gets_a_request() {
    let service = Service::start().await;
    let running = service.release.as_bytes();
    let other = service.release.replace("\"vcpus\":4", "\"vcpus\":8");
    assert_ne!(other, service.release);
    let gateway = ("gateway-stable.json", STABLE);
    let host = Host::new().await;
    type Entries<'a> = &'a [(&'a str, &'a [u8])];
    let cases: [(Entries, bool); 4] = [
        (&[gateway, ("chat-1.json", running)], true),
        (&[gateway, ("chat-2.json", other.as_bytes())], false),
        (&[gateway], false),
        // An entry of another name is for other programs.
        (&[gateway, ("later-1.json", running)], false),
    ];
    for (version, (entries, accepted)) in (1..).zip(cases) {
        host.publish(Edition {
            version,
            entries,
            ..Edition::default()
        });
        let listed = host.list.fetch().await.unwrap();
        let verifier = Verifier::new(listed.services)
            .with_test_root(service.collateral.clone(), service.root.clone());
        let channel = Channel::new(&service.origin, verifier).unwrap();
        let before = service.seen().len();
        let request = Request {
            method: "GET".to_owned(),
            path: "/hello".to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        let sent = channel.send(&request, None).await;
        assert_eq!(sent.is_ok(), accepted, "list {version}");
        if !accepted {
            assert!(matches!(sent, Err(ChannelError::Attestation(_))));
            // It was asked for its proof, and got nothing.
            assert_eq!(service.seen().len(), before + 1);
        }
    }
}
