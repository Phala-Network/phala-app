# Chat service

Runs the replies of Phala Chat and keeps the chats, encrypted. [SPEC.md](SPEC.md) has the design, [openapi.yaml](openapi.yaml) the API and [fixtures](fixtures/README.md) samples that clients replay too.

The service proves its hardware to clients and checks the gateway's before it sends anything. To try it on real hardware, see [deploy/README.md](deploy/README.md); a deployment for real chats comes with SPEC §6.

## Develop

Both commands need a Postgres that they may write to:

```sh
export DATABASE_URL=postgres://postgres:test@localhost/postgres
cargo test                      # each test makes a database of its own
cargo run --example local       # send, leave, come back, read
```

The gateway, the issuers and the machine are stand-ins in `tests/common`. The machine's quote is a recorded one with other contents, so no hardware signed it. The feature `stand-ins` lets tests skip that signature, and only that; a release build refuses the feature.
