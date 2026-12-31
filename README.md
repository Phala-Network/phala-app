# Phala

Private AI on your computer: a desktop app, the `phala-ai` command-line client and a
local API that send coding agents and other clients through verified
confidential AI services.

- [Install](docs/private-ai-proxy-install.md) the app or the CLI
- [What it does and how a request flows](apps/desktop/README.md)
- [CLI reference](apps/desktop/docs/cli.md), [settings files](apps/desktop/docs/configuration.md) and [account login](apps/desktop/docs/account-login.md)

The service side and the ACI protocol live in
[Private AI Gateway](https://github.com/Dstack-TEE/private-ai-gateway). This
repository uses its `aci-protocol` and `aci-verify` crates at a pinned commit.
Releases are also published
[there](https://github.com/Dstack-TEE/private-ai-gateway/releases).

## Development

- [Architecture](apps/desktop/docs/client-architecture.md)
- [`private-ai-proxy` crate](apps/desktop/cli/README.md)
- [Codex model catalog](apps/desktop/docs/codex-catalog.md)
- [Live end-to-end tests](apps/desktop/e2e/README.md)
- [Chat service](services/chat/SPEC.md)
- [The agent's computer](services/computer/README.md)
- [The program that makes and removes the computers](services/computer-pool/README.md)
- [Changelog](apps/desktop/CHANGELOG.md)

## Releases

- [Distribution architecture](apps/desktop/docs/distribution.md)
- [CLI distribution](apps/desktop/docs/cli-distribution.md)
- [npm](apps/desktop/npm/README.md)
- [Mac App Store](apps/desktop/docs/mac-app-store.md)

## License

[Apache-2.0](LICENSE)
