# The agent's computer

A small machine for one owner. The chat service lets the agent of a chat run commands in it. It waits blank, takes one owner, and switches itself off when they are done. It has no network and keeps nothing.

It has run on two Intel TDX test machines with dstack 0.6.9, not in production. A chat service whose settings name its release uses it ([SPEC](../chat/SPEC.md) §5).

## How it works

- **Owner.** Whoever claims a blank computer first owns it, by the SHA-256 of a secret. The computer writes that into the chip's log (`sandbox-owner` in RTMR3), which cannot be taken back, and returns a fresh proof over its TLS key and the caller's nonce. It refuses every other owner. The caller must check the proof before sending the secret or anything else: the release, the TLS key of this connection, the nonce, and that the log has exactly one owner after start-up, themselves.
- **Box.** Every command runs in a new [gVisor](https://gvisor.dev) box: an ordinary user without rights, a system folder that cannot be written to, no network. Only `/workspace` stays from one command to the next. When a command is over, the kernel ends all that is left in the box's group.
- **Files.** `/workspace` is memory, and so is all else that can be written to. This program never opens a file there: `tar`, `cat` and `head` do that inside a box, so a link that leads out ends in the box.

## Spreadsheets

After saving formulas with openpyxl, run `python3 /usr/local/share/xlsx/recalc.py sales.xlsx` before giving the file. Read the JSON even on exit code zero. `errors_found` lists broken cells and `not_computed` lists formulas that could not be evaluated. An `error` means recalculation failed. Older computers have no script, so the model is asked to use it only where installed.

The box includes Debian's headless Calc and Impress. [Anthropic's xlsx script](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/xlsx) runs Calc on a copy, then writes cached results into the original using an atomic file replacement. The unmodified scripts, license and attribution are in `/usr/local/share/xlsx`.

## Requests

HTTPS on port 8443. All but the claim need `Authorization: Bearer <secret>`. One thing runs at a time; others wait.

| Request | Answer |
| --- | --- |
| `POST /v1/claim` `{owner, nonce}`, both 64 lowercase hex digits | `{keyset, attestation, app_compose}`; 409 `claimed` for another owner. The proof binds the digest of `keyset` and the nonce as an ACI report does |
| `POST /v1/commands` `{command, timeout_seconds}`, 1 to 600 | Lines of JSON: `{"output"}` as it comes, then `{"exit"}` or `{"killed"}` with `time`, `memory`, `processes` or `output`. An empty line every 10 s means that it still runs. Without a last line the outcome is unknown. Closing the connection kills it |
| `GET`, `PUT /v1/files?path=` | A file, from `/workspace` on |
| `POST /v1/files?path=` | Puts a file beside what is there. If another one has its name, it gets a free one, as `a (2).csv`, and so does its folder if that is a link, a file or closed. `{path}` says which |
| `GET /v1/workspace` | All files as `tar.gz`. If it breaks off, it is not complete |
| `PUT /v1/workspace` | Unpacks such an archive; 409 `notEmpty` if there are files. If it breaks off, the computer ends |
| `GET /v1/claim` | Nothing; it keeps the computer from ending as idle |
| `DELETE /v1/claim` | The computer ends |

Errors are `{"error": {"kind", "message"}}`. The message of `refused` (422) is what the program in the box said.

| Limit | |
| --- | --- |
| Memory of a box with all files | 3 GiB; no swap |
| Files | What `/workspace` is mounted with: 1 GiB |
| Processes and threads | 400, those of gVisor included |
| Output of a command | 10 MiB |
| A file | 10 MiB, 30 s |
| All files, in or out | 120 s |
| Connections | 64 |
| Without a request from the owner | 3 minutes, then it ends |
| Without an owner | 24 hours, then it ends |

A stranger who can reach a blank computer can claim it. They get no data, but it is lost for everybody else.

## Build and test

```sh
docker buildx build -f services/computer/deploy/Dockerfile -t phala-computer:test .
```

The tests run real boxes in the computer's own image, in a container without network and with a disk that cannot be written to. Only the chip is a stand-in, which no release build can contain.

```sh
docker buildx build --target computer -f services/computer/deploy/Dockerfile -t phala-computer:base .
cd services/computer && cargo test --no-run
tests/run.sh "$PWD/target/debug/deps/computer-<hash>" "$PWD/target:$PWD/target"
```

## Release image

The [Chat image workflow](../../.github/workflows/chat-image.yml) compares two builds and runs the box tests from this commit in the first image. Pull requests stop before publication. An approved `chat-service-v<number>` tag publishes that same archive as `ghcr.io/phala-network/phala-chat-computer`, with its own provenance attestation. A tag already in use must match the proven digest.

From a clean checkout run `services/chat/deploy/build-image.sh computer computer.oci.tar` and compare the printed digest with the published one. Pin the digest in the template. Refresh the signed Debian snapshot in [the Dockerfile](deploy/Dockerfile) when updating the software in the box.

## On a real machine

The container writes the chip's log and switches the machine off with `nsenter` in the machine itself, which the tests do without. It needs these rights, and not `privileged`:

```yaml
read_only: true
pid: host
ports: ["8443:8443"]
cap_add: [SYS_ADMIN, SYS_PTRACE]
security_opt: ["seccomp=unconfined", "apparmor=unconfined"]
tmpfs:
  - /run
  - /tmp
  - /workspace:size=1g,uid=1000,gid=1000,mode=0755,nosuid,nodev
volumes:
  - /var/run/dstack.sock:/var/run/dstack.sock
```

The gateway must pass port 8443 through (`<app>-8443s.<domain>`), so that TLS ends in this program.

Before it switches off, it tells the host so (`shutdown.progress`). Without that the host starts the machine again. A machine that is off still costs its disk until [the program that makes them](../computer-pool/README.md) deletes it.
