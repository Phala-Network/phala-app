# Chat service

Runs the replies of Phala Chat and keeps the chats, encrypted. [SPEC.md](SPEC.md) has the design, [openapi.yaml](openapi.yaml) the API and [fixtures](fixtures/README.md) samples that clients replay too.

There is no server to deploy yet: the parts that prove the hardware to clients, and check the gateway's, come next.

## Develop

Both commands need a Postgres that they may write to:

```sh
export DATABASE_URL=postgres://postgres:test@localhost/postgres
cargo test                      # each test makes a database of its own
cargo run --example local       # send, leave, come back, read
```

The gateway and the issuers are stand-ins in `tests/common`.
