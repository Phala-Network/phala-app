# Chat service

Runs the replies of Phala Chat and keeps the chats, encrypted. [SPEC.md](SPEC.md) has the design, [openapi.yaml](openapi.yaml) the API and [fixtures](fixtures/README.md) samples that clients replay too.

The service proves its hardware to clients and checks the gateway's before it sends anything. To try it on real hardware, see [deploy/README.md](deploy/README.md); a deployment for real chats comes with SPEC §6. [page/README.md](page/README.md) is about the web app on machines of our own.

## Develop

The tests need a Postgres that they may write to:

```sh
export DATABASE_URL=postgres://postgres:test@localhost/postgres
cargo test                      # each test makes a database of its own
```

`tests/previous.sh <commit>` runs the tests of an earlier service on the migrations of this one, as both run side by side during an update, and refuses a migration that was changed since. CI does it for the commit in `tests/release-in-use`: **write the commit of each release there once it runs.**

A new migration also needs its checksum in `fixtures/frozen/migrations.json` and rows in `tests/service/upgrade.rs`, so that the ones after it are tried on a filled database. What a release has written stays readable: see [Frozen](fixtures/README.md#frozen).

The gateway, the issuers and the machine are stand-ins in `tests/common`, on machines of `apps/desktop/test-hardware`, whose quotes no hardware signed. The feature `stand-ins` lets tests skip that signature, and only that; a release build refuses the feature.
