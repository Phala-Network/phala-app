# Phala

Phala runs AI coding agents through a local, user-owned gateway that
verifies confidential-computing evidence before forwarding requests. This
package installs its `phala-app` CLI together with the per-user background service and
the agent credential helper.

## Install

```sh
npm install --global private-ai-proxy
```

It runs on macOS 13 or later on Apple silicon, and on Windows and Linux on arm64
and x64. Linux uses
a static build that supports both musl and glibc distributions. Do not install with
`--omit=optional`, and install a tag or
an exact version rather than a prerelease range. The
[install guide](https://github.com/Dstack-TEE/private-ai-gateway/blob/main/docs/private-ai-proxy-install.md#npm)
explains both and lists other ways to install, including the desktop app.

## Use

```sh
phala-app --help
phala-app profiles login work
phala-app start
phala-app status
```

The CLI's [old names](https://github.com/Dstack-TEE/private-ai-gateway/blob/main/apps/desktop/docs/cli.md#old-names)
keep working.

The service can also serve its management UI to a browser on `127.0.0.1`. It is
off by default. To set it up before enabling protection, start the background
service with `phala-app service start`.

```sh
phala-app settings set web-ui.enabled true
phala-app web-ui password show    # the generated sign-in password
phala-app app open --web
```

[Web UI](https://github.com/Dstack-TEE/private-ai-gateway/blob/main/apps/desktop/docs/cli.md#web-ui)
covers the password, access from another machine, and the security model.
[The CLI reference](https://github.com/Dstack-TEE/private-ai-gateway/blob/main/apps/desktop/docs/cli.md)
documents every command.

For help with Phala, email [support@redpill.ai](mailto:support@redpill.ai).

Source and release notes: https://github.com/Dstack-TEE/private-ai-gateway
